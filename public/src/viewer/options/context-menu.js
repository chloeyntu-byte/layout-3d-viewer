// View option `contextMenu`: right click (or Shift+F10 / the menu key on the viewport) opens the
// shape menu: select net, show only, section here, copy; on a hierarchy row, the module menu. Off: no menu
// and none of its listeners.
import { byId, canvas, hierarchyList, viewport } from '../dom.js';
import { defineOption } from '../option-registry.js';
import { closeContextMenu, openContextMenu, openHierarchyMenu, visiblePickAt } from '../pointing.js';

let bound = null;

defineOption({
  id: 'contextMenu', title: 'Context menu', group: 'Pointing', cost: 'free', default: true,
  description: 'Right click (Shift+F10) on a shape: select net, show only, section here, copy name',
  enable() {
    const menu = byId('contextMenu');
    const rowMenu = document.createElement('div');
    Object.assign(rowMenu, { id: 'hierarchyMenu', className: 'context-menu hierarchy-menu', hidden: true });
    rowMenu.setAttribute('role', 'menu');
    rowMenu.setAttribute('aria-label', 'Module actions');
    document.body.append(rowMenu);
    const onMenuKey = (event) => {
      const menu = event.currentTarget;
      const buttons = [...menu.querySelectorAll('button:not(:disabled)')];
      const index = buttons.indexOf(document.activeElement);
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeContextMenu(); (menu === rowMenu ? rowReturn : viewport)?.focus(); }
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
      }
    };
    const onOutside = (event) => { if (![menu, rowMenu].some((element) => element?.contains(event.target))) closeContextMenu(); };
    let rowReturn = null;
    // Right click, or the context-menu key on a focused row.
    const onRowMenu = (event) => {
      const row = event.target.closest?.('.hierarchy-row');
      if (!row?.dataset.path) return;
      event.preventDefault();
      rowReturn = row.querySelector('.hierarchy-item');
      const box = row.getBoundingClientRect();
      openHierarchyMenu(rowMenu, event.clientX || box.left + 40, event.clientY || box.bottom, row.dataset.path);
    };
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
    rowMenu.addEventListener('keydown', onMenuKey);
    hierarchyList?.addEventListener('contextmenu', onRowMenu);
    window.addEventListener('pointerdown', onOutside, true);
    viewport?.addEventListener('keydown', onViewportKey);
    bound = { menu, rowMenu, onRowMenu, onMenuKey, onOutside, onViewportKey };
  },
  disable() {
    if (!bound) return;
    closeContextMenu();
    bound.menu?.removeEventListener('keydown', bound.onMenuKey);
    bound.rowMenu.remove();
    hierarchyList?.removeEventListener('contextmenu', bound.onRowMenu);
    window.removeEventListener('pointerdown', bound.onOutside, true);
    viewport?.removeEventListener('keydown', bound.onViewportKey);
    bound = null;
  },
});
