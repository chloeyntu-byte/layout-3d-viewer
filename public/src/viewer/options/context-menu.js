// View option `contextMenu`: right click (or Shift+F10 / the menu key on the viewport) opens the
// shape menu: select net, show only, section here, copy. Off: no menu and none of its listeners.
import { byId, canvas, viewport } from '../dom.js';
import { defineOption } from '../option-registry.js';
import { closeContextMenu, openContextMenu, visiblePickAt } from '../pointing.js';

let bound = null;

defineOption({
  id: 'contextMenu', title: 'Context menu', group: 'Pointing', cost: 'free', default: true,
  description: 'Right click (Shift+F10) on a shape: select net, show only, section here, copy name',
  enable() {
    const menu = byId('contextMenu');
    const onMenuKey = (event) => {
      const buttons = [...menu.querySelectorAll('button:not(:disabled)')];
      const index = buttons.indexOf(document.activeElement);
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeContextMenu(); viewport.focus(); }
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
      }
    };
    const onOutside = (event) => { if (menu && !menu.hidden && !menu.contains(event.target)) closeContextMenu(); };
    // Keyboard path to the context menu: Shift+F10 / the context-menu key on the viewport picks the centre.
    const onViewportKey = (event) => {
      if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
        const rect = canvas.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        const hit = visiblePickAt(x, y);
        if (hit) { event.preventDefault(); openContextMenu(x, y, hit); }
      }
    };
    menu?.addEventListener('keydown', onMenuKey);
    window.addEventListener('pointerdown', onOutside, true);
    viewport?.addEventListener('keydown', onViewportKey);
    bound = { menu, onMenuKey, onOutside, onViewportKey };
  },
  disable() {
    if (!bound) return;
    closeContextMenu();
    bound.menu?.removeEventListener('keydown', bound.onMenuKey);
    window.removeEventListener('pointerdown', bound.onOutside, true);
    viewport?.removeEventListener('keydown', bound.onViewportKey);
    bound = null;
  },
});
