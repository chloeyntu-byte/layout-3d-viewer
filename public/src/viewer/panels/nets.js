// Net list panel.
import { netMatches } from '../../model.js';
import { S } from '../state.js';
import { netList, netSearch } from '../dom.js';
import { escapeHtml } from '../util.js';
import { traceNet } from '../selection.js';

export function updateNetPanel() {
  if (!netList || !S.currentIndex) return;
  const search = netSearch?.value || '';
  const matching = search
    ? S.currentIndex.netRows.filter((record) => netMatches(record, search))
    : S.currentIndex.netRows;
  const rows = matching.slice(0, 180);
  netList.textContent = '';
  for (const record of rows) {
    const traced = S.selectedNetKeys.has(record.key);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `net-row${traced ? ' selected' : ''}`;
    button.dataset.netKey = record.key;
    button.title = `${record.path}::${record.net}\n${record.layers.join(', ')}`;
    button.innerHTML = `<span class="net-name">${escapeHtml(record.net)}</span><span class="net-scope">${escapeHtml(record.path)}</span><span class="net-count">${record.shapeCount}</span>`;
    button.addEventListener('click', (event) => traceNet(record.key, event.ctrlKey || event.metaKey));
    netList.append(button);
  }
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'list-note';
    empty.textContent = S.currentIndex.netRows.length ? 'No matching scoped nets' : 'No electrical net data in this export';
    netList.append(empty);
  }
}
