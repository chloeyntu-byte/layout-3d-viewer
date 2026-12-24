// View option `bookmarks`: the Saved views panel (save, restore, copy a view link). The `viewState`
// URL parameter and api.view.captureState/applyState keep working when it is off.
import { S } from '../state.js';
import { byId, pickInfo } from '../dom.js';
import { copyText } from '../util.js';
import { defineOption } from '../option-registry.js';
import { captureViewState, readBookmarks, renderBookmarkList, viewUrl, writeBookmarks } from '../bookmarks.js';

let listeners = null;

defineOption({
  id: 'bookmarks', title: 'Saved views', group: 'Tools', cost: 'free', default: true,
  description: 'Panel to save and restore named views (camera, selection, layers, section) and copy a view link',
  enable() {
    listeners = new AbortController();
    const { signal } = listeners;
    byId('saveBookmarkBtn')?.addEventListener('click', () => {
      if (!S.currentData) return;
      const input = byId('bookmarkName');
      const name = (input?.value || '').trim() || `View ${readBookmarks().length + 1}`;
      writeBookmarks([captureViewState(name), ...readBookmarks().filter((bookmark) => bookmark.name !== name)]);
      if (input) input.value = '';
      renderBookmarkList();
      pickInfo.textContent = `Saved view ${name}`;
    }, { signal });
    byId('bookmarkName')?.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); byId('saveBookmarkBtn')?.click(); } }, { signal });
    byId('copyViewLinkBtn')?.addEventListener('click', () => { if (S.currentData) copyText(viewUrl(captureViewState('link'))); }, { signal });
    byId('bookmarksPanel')?.addEventListener('toggle', renderBookmarkList, { signal });
    const panel = byId('bookmarksPanel');
    if (panel) panel.hidden = false;
  },
  disable() {
    listeners?.abort();
    listeners = null;
    const panel = byId('bookmarksPanel');
    if (panel) { panel.open = false; panel.hidden = true; }
  },
});
