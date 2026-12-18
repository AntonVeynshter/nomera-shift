import { readTaskInventory } from './store.mjs';
import { taskStoreOptions } from './profile.mjs';
import { noSymlinkPath } from './paths.mjs';
import { isExecutionControlError, requireExecutionBudget } from './execution-context.mjs';

// Explicit opt-in authority observation. This never initializes a store or
// mutates task state. Source-only operations do not open coordination storage.
export function readUsageOutcomes(profile, taskIds = [], { inventory = readTaskInventory, maxTasks = 10000, operationContext } = {}) {
  const helper = taskStoreOptions(profile);
  const context = operationContext === undefined ? helper.operationContext : operationContext;
  const check = () => { if (context !== undefined) requireExecutionBudget(context); };
  check();
  const wanted = new Set(taskIds);
  if (!wanted.size) return { authority: 'shift-task-store', projectId: profile.projectId, tasks: [], complete: true, snapshotId: null };
  let result, tasks = [], offset = 0, snapshotId;
  try {
    noSymlinkPath(profile.privateRoot, profile.dbPath, { finalMayBeMissing: true, operationContext: context });
    do {
      check();
      result = inventory({ dbPath: profile.dbPath, projectId: profile.projectId, ...helper,
        ...(context === undefined ? {} : { operationContext: context }) },
        { offset, limit: 100, ...(snapshotId ? { snapshotId } : {}) });
      check();
      if (!snapshotId) snapshotId = result.snapshotId;
      if (result.snapshotId !== snapshotId) throw Object.assign(new Error('changed'), { code: 'INVENTORY_SNAPSHOT_CHANGED' });
      tasks.push(...result.tasks.filter(t => wanted.has(t.id)));
      if (tasks.length === wanted.size || result.nextOffset === null) break;
      offset = result.nextOffset;
      if (offset >= maxTasks) throw Object.assign(new Error('limit'), { code: 'OUTCOME_SCAN_LIMIT' });
    } while (true);
    return { authority: 'shift-task-store', projectId: profile.projectId, tasks, snapshotId, complete: tasks.length === wanted.size };
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    check();
    return { authority: null, projectId: profile.projectId, tasks: [], complete: false,
      reason: typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'TASK_STORE_UNAVAILABLE' };
  }
}
export { checkedTaskOutcome } from './usage-task-evidence.mjs';
