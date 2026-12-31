// The panels around the 3D view while an analysis mode runs, and the "Wide view" button.
// Going from Off to a mode gives the picture room: the explorer folds to its rail and the inspector sections
// that have nothing to do with the mode (pins, connectivity trace) close. Back at Off, everything the user did
// not touch meanwhile returns. A user who opens the explorer during a mode keeps it there next time, too.
import { byId, inspectorDrawer, workspaceDrawer } from './dom.js';

const STORE = 'vl3d.workspace.v1';
export const NARROW = 900; // below, the panels are tabs under the view
const read = () => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } };
const write = (patch) => { try { localStorage.setItem(STORE, JSON.stringify({ ...read(), ...patch })); } catch { /* not remembered */ } };

let analysing = false;
let wide = null;           // drawers the button closed: [{ drawer }]
const changed = new Map(); // details -> the state this module gave them, to tell the user's clicks apart

function setOpen(details, open) {
  if (!details || details.open === open) return false;
  changed.set(details, open);
  details.open = open;
  return true;
}
const sections = () => [byId('pinSection'), byId('traceSection')].filter(Boolean);
let before = [];

// analysisMode(true) on every switch to a mode (also from one to another), false at Off.
export function analysisMode(active, { entered = false } = {}) {
  if (active && entered) document.querySelector('.inspector-scroll')?.scrollTo(0, 0); // the mode's panel is on top
  if (active === analysing) return;
  analysing = active;
  if (active) {
    if (window.innerWidth > NARROW && read().explorerInModes !== 'open') before.push(...[workspaceDrawer].filter((drawer) => setOpen(drawer, false)));
    before.push(...sections().filter((section) => setOpen(section, false)));
  } else {
    for (const details of before) if (changed.get(details) === false && !details.open && !wide?.includes(details)) setOpen(details, true);
    before = [];
  }
  syncButton();
}

function syncButton() {
  const tab = byId('pinsTab');
  if (tab) tab.textContent = analysing ? 'Analysis' : 'Pins & trace';
  const pressed = !workspaceDrawer?.open && (analysing || !inspectorDrawer?.open);
  byId('wideViewBtn')?.setAttribute('aria-pressed', String(pressed));
}

// The button: explorer away, and without a mode the inspector too; pressed again, back.
function toggleWide() {
  const pressed = byId('wideViewBtn').getAttribute('aria-pressed') === 'true';
  if (analysing) { // only the explorer, and only for as long as a mode runs
    if (setOpen(workspaceDrawer, pressed) && !pressed) before.push(workspaceDrawer);
    write({ explorerInModes: pressed ? 'open' : 'closed' });
  } else if (pressed) {
    const drawers = wide?.length ? wide : [workspaceDrawer, inspectorDrawer];
    wide = null;
    for (const drawer of drawers) setOpen(drawer, true);
  } else {
    wide = [workspaceDrawer, inspectorDrawer].filter((drawer) => setOpen(drawer, false));
  }
  syncButton();
}

export function bindWorkspace() {
  byId('wideViewBtn')?.addEventListener('click', toggleWide);
  for (const drawer of [workspaceDrawer, inspectorDrawer]) {
    drawer?.addEventListener('toggle', () => {
      const byUser = changed.get(drawer) !== drawer.open;
      if (byUser) { changed.delete(drawer); if (analysing && drawer === workspaceDrawer) write({ explorerInModes: drawer.open ? 'open' : 'closed' }); }
      syncButton();
    });
  }
  // The Appearance panel floats over the view; Escape puts it away.
  const appearance = byId('appearanceToolbar');
  appearance?.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !appearance.open || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    appearance.open = false;
    appearance.querySelector('summary')?.focus();
  });
}
