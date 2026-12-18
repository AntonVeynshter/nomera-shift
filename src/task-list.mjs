import { requireValue } from './errors.mjs';
import { MAX_OUTPUT_BYTES, shortenUtf8 } from './format.mjs';
import { taskRunMatch } from './inventory.mjs';
import { renewalObservation } from './task-metadata.mjs';

const defaultFit = payload => Buffer.byteLength(JSON.stringify(payload) + '\n', 'utf8') <= MAX_OUTPUT_BYTES;

function taskTitlePreview(title) {
  let preview = shortenUtf8(title, 256);
  if (Buffer.byteLength(JSON.stringify(preview), 'utf8') > 512) {
    let prefix = '';
    for (const point of title) {
      const candidate = prefix + point + '\u2026';
      if (Buffer.byteLength(candidate, 'utf8') > 256 ||
          Buffer.byteLength(JSON.stringify(candidate), 'utf8') > 512) break;
      prefix += point;
    }
    preview = prefix + '\u2026';
  }
  return { titlePreview: preview, titleTruncated: preview !== title };
}

/** Project complete task metadata with a caller-specific encoded-output budget. */
export function projectTaskList(inventory, fits = defaultFit) {
  const tasks = inventory.tasks.map(task => ({
    id: task.id, revision: task.revision, state: task.state,
    ...(task.assignment ? renewalObservation(task.assignment) : {}),
    ...(task.assignment?.preparation === true ? { preparation: true } : {}),
    ...(typeof task.title === 'string' ? taskTitlePreview(task.title) : {}),
    ...(inventory.filter?.runId === undefined ? {} : { runMatch: runMatch(inventory, task) }),
  }));
  return fitTaskList(inventory, tasks, fits);
}

function listHeader(inventory, returned) {
  return {
    ok: true, kind: 'task-list',
    projectId: inventory.projectId, authorityId: inventory.authorityId, snapshotId: inventory.snapshotId,
    total: inventory.total, offset: inventory.offset, returned,
    nextOffset: inventory.offset + returned < inventory.total ? inventory.offset + returned : null,
    countsByState: inventory.countsByState,
    ...(inventory.filter ? { filters: Object.keys(inventory.filter), sourceTotal: inventory.sourceTotal } : {}),
  };
}

// A tuple never shortens a task ID. A run filter adds exactly one column.
export function compactTaskList(inventory, fits) {
  const withRun = inventory.filter?.runId !== undefined;
  const columns = ['id', 'state', 'revision'];
  if (withRun) columns.push('runMatch');
  const tasks = inventory.tasks.map(task => {
    const row = [task.id, task.state, task.revision];
    if (withRun) row.push(runMatch(inventory, task));
    return row;
  });
  // Only the explicit CLI JSON Lines format fits each record separately.
  if (fits === undefined) return { ...listHeader(inventory, tasks.length), columns, tasks };
  return fitTaskList(inventory, tasks, fits, { columns });
}

function runMatch(inventory, task) {
  return Object.hasOwn(inventory.runMatches ?? {}, task.id) ? inventory.runMatches[task.id]
    : taskRunMatch(task, inventory.filter.runId);
}

function fitTaskList(inventory, tasks, fits, extra = {}) {
  const view = () => ({ ...listHeader(inventory, tasks.length), ...extra, tasks });
  let payload = view();
  while (tasks.length > 1 && !fits(payload)) {
    tasks.pop();
    payload = view();
  }
  // The title is only a marked preview; never let it displace a complete ID.
  while (tasks.length === 1 && tasks[0].titlePreview && !fits(payload)) {
    tasks[0].titlePreview = shortenUtf8(tasks[0].titlePreview,
      Buffer.byteLength(tasks[0].titlePreview, 'utf8') - 1);
    tasks[0].titleTruncated = true;
    payload = view();
  }
  requireValue(fits(payload) && (tasks.length > 0 || inventory.offset === inventory.total),
    'OUTPUT_ID_BUDGET_EXCEEDED', 'The complete identifiers exceed the output budget. Use shorter configured identifiers.');
  return payload;
}
