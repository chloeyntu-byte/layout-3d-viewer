// The row in the task area for the layout being opened or reloaded: from the export in Virtuoso, if there is one,
// to the first picture. The stages and counts come from the exporter, the importer, the reader and the scene builder.
import { S } from './state.js';
import { tasks } from '../task-area.js';

const ID = 'layout';
// `weight`: seconds that 180,000 shapes take without a GPU. A layout that was opened before weighs them itself.
const LOAD = [
  { id: 'read', label: 'Reading the layout', weight: 1.6 }, { id: 'parse', label: 'Taking over shapes', weight: 1.3 },
  { id: 'index', label: 'Indexing nets and hierarchy', weight: 1.1 }, { id: 'shapes', label: 'Building wires', weight: 1.2 },
  { id: 'vias', label: 'Building vias and contacts', weight: 0.6 }, { id: 'draw', label: 'Drawing', weight: 3 },
];
const plain = (stages) => stages.map(({ id, label }) => ({ id, label }));
const EXPORT = [{ id: 'start', label: 'Starting Virtuoso' }, { id: 'export', label: 'Reading the cells in Virtuoso' }, { id: 'convert', label: 'Converting' }, { id: 'write', label: 'Writing the layout' }, { id: 'publish', label: 'Checking and storing' }];
const IMPORT = [{ id: 'import', label: 'Reading the file' }, { id: 'place', label: 'Placing cells' }, { id: 'store', label: 'Writing the layout' }, { id: 'check', label: 'Checking' }];
// Names of the tools (tools/oa_session.py, tools/import_stream_layout.py) -> stages here.
const EXPORT_STAGE = { start: 'start', read: 'export', convert: 'convert', write: 'write', publish: 'publish' };
const IMPORT_STAGE = { import: 'import', shapes: 'place', write: 'store', check: 'check' };

let task = null;
let kind = '';
let set = '';

export const loadTaskRuns = () => Boolean(task?.active);

/** `what`: 'open' or 'reload'; with `key`, the times of the last run of the same layout count. */
export function beginLoadTask(title, { key = '', what = 'open', cancel = null } = {}) {
  kind = `${what}:${key}`;
  set = '';
  task = tasks.start({ id: ID, title, kind, stages: LOAD, cancel });
  return task;
}

export function loadStep(stage, patch = {}) { task?.update({ stage, ...patch }); }

// Before the loading proper: the stages of an export or import come in front, once it is known which there are.
function toolStep(name, stages, known, progress) {
  if (!task?.active || !progress) return;
  const stage = known[progress.stage];
  if (!stage) return;
  // A Virtuoso that was still ready does not have to be started: another duration, too.
  const wanted = stage === 'start' || set === `${name}:cold` ? `${name}:cold` : name;
  if (set !== wanted) {
    set = wanted;
    task.update({ kind: `${kind}:${wanted}`, stages: [...(name === 'export' && wanted === name ? stages.slice(1) : stages), ...plain(LOAD)] });
  }
  task.update({ stage, done: progress.done ?? null, total: progress.total ?? null, ...(progress.detail !== undefined ? { detail: progress.detail } : {}) });
}
export const exportStep = (progress) => toolStep('export', EXPORT, EXPORT_STAGE, progress);
export const importStep = (progress) => toolStep('import', IMPORT, IMPORT_STAGE, progress);

/** Counts of the sliced passes (scene-build.js, runBuildSliced) as the progress of `stage`, between `from` and `to` of it. */
export function sliceSteps(stage, from = 0, to = 1) {
  return ({ label, done, total }) => {
    if (total > 1) loadStep(stage, { fraction: from + (to - from) * done / total });
    else if (label) loadStep(stage, { detail: label });
  };
}

/** Says that the picture is drawn next and lets the browser show it: from here the page may not answer for seconds. */
export async function announceDrawing() {
  if (!task?.active) return;
  loadStep('draw');
  await task.paint();
}

/** `mine`: only if it is still this row (another load may have taken it over). */
export function endLoadTask(error = null, mine = task) {
  if (!task?.active || mine !== task) return;
  if (error) task.fail(error); else tasks.remove(`viewer/${ID}`);
}

/** Ends the row when the picture is on screen. */
export async function finishLoadTask(detail = '') {
  const mine = task;
  if (!mine?.active) return;
  loadStep('draw');
  await S.frameDrawn();
  mine.done(detail);
}
