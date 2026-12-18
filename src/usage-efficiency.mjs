import { METRIC_KEYS, countString } from './usage-normalize.mjs';
import { normalizeVerificationRef as ref, verificationRef as verification, taskVerificationRef as taskVerification,
  taskCategory, normalizeTaskSnapshotId, indexTaskEvidence as outcomeIndex } from './usage-task-evidence.mjs';

// Pure reducer over a reconciled ledger view. It neither observes a machine nor
// verifies external files. Task-store snapshots and observer receipts are inputs.
export const EFFICIENCY_PHASES = Object.freeze([
  'development', 'coordination', 'testing', 'context-recovery', 'unclassified',
]);
const PHASE_ALIASES = new Map([
  ['development', 'development'], ['coordination', 'coordination'],
  ['testing', 'testing'], ['qa', 'testing'],
  ['context-recovery', 'context-recovery'], ['recovery', 'context-recovery'],
]);
const DETAIL_LIMIT = 100;
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const string = (value, max = 256) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && !/[\u0000-\u001f]/.test(value) ? value : null;
const keyOf = (...values) => JSON.stringify(values);
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const sorted = set => [...set].sort(order);
function requireInput(condition, message, code = 'USAGE_EFFICIENCY_INPUT') {
  if (!condition) throw Object.assign(new Error(message), { code });
}
function clock(value) {
  // Millisecond precision, explicit zone, and calendar validation prevent Date
  // rollover and silent truncation from becoming a purported measured duration.
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] ||
      hour > 23 || minute > 59 || second > 59) return null;
  const parsed = Date.parse(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
function metrics(records) {
  return Object.fromEntries(METRIC_KEYS.map(name => {
    let measured = 0n, estimated = 0n, m = 0, e = 0, u = 0;
    for (const record of records) {
      const field = record.metrics?.[name];
      const count = countString(field?.value);
      if (count === null || !['measured', 'estimated'].includes(field?.quality)) { u++; continue; }
      if (field.quality === 'measured') { measured += BigInt(count); m++; }
      else { estimated += BigInt(count); e++; }
    }
    return [name, { measured: m ? String(measured) : null, estimated: e ? String(estimated) : null,
      measuredRecords: m, estimatedRecords: e, unknownRecords: u }];
  }));
}
function inspectRun(task, runId, projectId, taskId) {
  if (!task) return null;
  const candidates = [
    ...(object(task.run) ? [{ run: task.run, verified: task.lastConfirmed?.action === 'technical_acceptance' &&
      task.lastConfirmed.runId === task.run.runId && ref(task.lastConfirmed.evidence) === taskVerification(task) &&
      clock(task.lastConfirmed.factualAt) !== null && clock(task.lastConfirmed.factualAt) === clock(task.lastVerified?.at)
        ? task.lastVerified : null }] : []),
    ...(Array.isArray(task.runHistory) ? task.runHistory.filter(object).map(run => ({ run, verified: run.verification })) : []),
  ].filter(({ run }) => run.runId === runId);
  if (candidates.length !== 1) return null;
  const { run, verified } = candidates[0], inspection = run.inspection;
  if ((run.projectId && run.projectId !== projectId) || (run.taskId && run.taskId !== taskId) ||
      !object(inspection) || inspection.runId !== runId || inspection.state !== run.state ||
      clock(inspection.recordedAt) === null || !string(inspection.receiptRef ?? run.receiptRef, 1024) ||
      !['running', 'completed', 'failed', 'unknown'].includes(run.state)) return null;
  return { state: run.state, verified: run.state === 'completed' && verification(verified) !== null };
}
function receiptProjection(receipt) {
  return {
    schemaVersion: receipt?.schemaVersion, projectId: string(receipt?.projectId), taskId: string(receipt?.taskId),
    predecessorSessionId: string(receipt?.predecessorSessionId), successorSessionId: string(receipt?.successorSessionId),
    successorStartedAt: string(receipt?.successorStartedAt), firstVerifiedActionAt: string(receipt?.firstVerifiedActionAt),
    verificationRef: ref(receipt?.verificationRef),
    observationSources: {
      successorStartedAt: string(receipt?.observationSources?.successorStartedAt, 1024),
      firstVerifiedActionAt: string(receipt?.observationSources?.firstVerifiedActionAt, 1024),
    },
  };
}
function measureRecovery(receipt, tasks, sessions, observedTasks) {
  const result = { ...receipt, successorToVerifiedActionMs: { value: null, quality: 'unknown', reason: null },
    firstVerifiedActionProven: false, disappearanceAt: null, downtimeMs: null,
    predecessorAgentIds: [], successorAgentIds: [] };
  const unknown = reason => {
    result.successorToVerifiedActionMs.reason = reason;
    return result;
  };
  if (receipt.schemaVersion !== 1) return unknown('RECOVERY_SCHEMA_UNSUPPORTED');
  const { projectId, taskId, predecessorSessionId, successorSessionId } = receipt;
  if (!projectId || !taskId || !predecessorSessionId || !successorSessionId)
    return unknown('RECOVERY_IDENTITY_MISSING');
  if (predecessorSessionId === successorSessionId) return unknown('RECOVERY_SESSIONS_NOT_DISTINCT');
  const taskKey = keyOf(projectId, taskId);
  if (!observedTasks.has(taskKey)) return unknown('RECOVERY_TASK_OUTSIDE_OBSERVATION');
  const previous = sessions.get(keyOf(projectId, taskId, predecessorSessionId));
  const next = sessions.get(keyOf(projectId, taskId, successorSessionId));
  if (!previous || !next) return unknown('RECOVERY_SESSION_NOT_OBSERVED');
  result.predecessorAgentIds = sorted(previous);
  result.successorAgentIds = sorted(next);
  if (!receipt.observationSources.successorStartedAt || !receipt.observationSources.firstVerifiedActionAt)
    return unknown('RECOVERY_CLOCK_SOURCE_MISSING');
  const start = clock(receipt.successorStartedAt), end = clock(receipt.firstVerifiedActionAt);
  if (start === null || end === null) return unknown('RECOVERY_CLOCK_INVALID_OR_MISSING');
  const task = tasks.get(taskKey), verifiedRef = taskVerification(task);
  if (!verifiedRef) return unknown('RECOVERY_TASK_VERIFICATION_NOT_OBSERVED');
  if (!receipt.verificationRef || receipt.verificationRef !== verifiedRef)
    return unknown('RECOVERY_VERIFICATION_REF_MISMATCH');
  const verifier = string(task.lastVerified.by?.sessionUuid);
  if (verifier && verifier !== successorSessionId) return unknown('RECOVERY_VERIFIER_SESSION_MISMATCH');
  const authoritativeEnd = clock(task.lastVerified.at);
  if (authoritativeEnd === null || end !== authoritativeEnd)
    return unknown('RECOVERY_VERIFICATION_TIME_MISMATCH');
  if (end < start) return unknown('RECOVERY_NEGATIVE_INTERVAL');
  result.successorToVerifiedActionMs = { value: String(BigInt(end) - BigInt(start)), quality: 'measured',
    basis: 'Observer-receipt start clock and matching task-store verification clock.' };
  return result;
}

/**
 * Aggregate already reconciled, normalized usage events. No role, final usage
 * status, token amount, or evidence filename establishes task or attempt success.
 * Observer receipt references are not opened or authenticated by this reducer.
 */
export function deriveEfficiency(records, { outcomes = null, recoveryReceipts = [] } = {}) {
  requireInput(Array.isArray(records) && records.length <= 100000,
    'Efficiency requires at most 100000 reconciled usage records.');
  requireInput(Array.isArray(recoveryReceipts) && recoveryReceipts.length <= 10000,
    'Recovery receipts must be an array of at most 10000 items.');
  const ids = new Set(), phases = new Map(EFFICIENCY_PHASES.map(phase => [phase, []]));
  const attempts = new Map(), observedTasks = new Map(), sessions = new Map(), runs = new Map();
  const authority = outcomes?.authority === 'shift-task-store' ? 'shift-task-store' : null;
  const defaultProject = authority ? string(outcomes.projectId) : null;
  const snapshotReason = authority && outcomes.snapshotId != null && !normalizeTaskSnapshotId(outcomes.snapshotId)
    ? 'TASK_SNAPSHOT_ID_INVALID' : null;
  const tasks = outcomeIndex(outcomes);
  let missingAttemptRecords = 0, unassignedRecords = 0, unknownProjectRecords = 0;
  for (const record of records) {
    requireInput(object(record), 'Each usage record must be an object.');
    const id = string(record.id);
    requireInput(id !== null, 'Each reconciled usage record needs a bounded event identity.');
    requireInput(!ids.has(id), 'Reconcile duplicate event identities before efficiency aggregation.',
      'USAGE_EFFICIENCY_UNRECONCILED');
    ids.add(id);
    phases.get(PHASE_ALIASES.get(record.phase) || 'unclassified').push(record);
    const projectId = string(record.projectId) || defaultProject, taskId = string(record.taskId);
    const attemptId = string(record.attemptId), sessionId = string(record.sessionId), agentId = string(record.agentId);
    if (!taskId) unassignedRecords++;
    if (!projectId) unknownProjectRecords++;
    if (taskId) {
      const taskKey = keyOf(projectId, taskId);
      if (!observedTasks.has(taskKey)) observedTasks.set(taskKey, { projectId, taskId });
      if (projectId && sessionId) {
        const sessionKey = keyOf(projectId, taskId, sessionId);
        if (!sessions.has(sessionKey)) sessions.set(sessionKey, new Set());
        if (agentId) sessions.get(sessionKey).add(agentId);
      }
    }
    if (!projectId || !taskId || !attemptId) missingAttemptRecords++;
    else {
      const attemptKey = keyOf(projectId, taskId, attemptId);
      if (!attempts.has(attemptKey)) attempts.set(attemptKey, { projectId, taskId, attemptId,
        sessionIds: new Set(), agentIds: new Set(), records: 0 });
      const attempt = attempts.get(attemptKey);
      attempt.records++;
      if (sessionId) attempt.sessionIds.add(sessionId);
      if (agentId) attempt.agentIds.add(agentId);
    }
    const runId = string(record.runId);
    if (projectId && taskId && runId) runs.set(keyOf(projectId, taskId, runId), { projectId, taskId, runId });
  }
  const taskCounts = { accepted: 0, awaitingAuthor: 0, verifiedUnaccepted: 0, unverified: 0, missing: 0 };
  const taskItems = sorted(observedTasks.keys()).map(key => {
    const value = { ...observedTasks.get(key), ...(snapshotReason
      ? { category: 'missing', reason: snapshotReason } : taskCategory(tasks.get(key))) };
    taskCounts[value.category]++;
    return value;
  });
  const runCounts = { completed: 0, failed: 0, running: 0, unknown: 0, verifiedCompleted: 0 };
  for (const { projectId, taskId, runId } of runs.values()) {
    const inspected = inspectRun(tasks.get(keyOf(projectId, taskId)), runId, projectId, taskId);
    if (inspected) { runCounts[inspected.state]++; if (inspected.verified) runCounts.verifiedCompleted++; }
    else runCounts.unknown++;
  }
  const groupedReceipts = new Map();
  for (let index = 0; index < recoveryReceipts.length; index++) {
    const receipt = receiptProjection(recoveryReceipts[index]);
    // A verification for one successor can contribute once. Different predecessor
    // claims or clocks for that identity are a conflict, not extra recoveries.
    const key = receipt.projectId && receipt.taskId && receipt.successorSessionId && receipt.verificationRef
      ? keyOf(receipt.projectId, receipt.taskId, receipt.successorSessionId, receipt.verificationRef) : keyOf('invalid', index);
    const signature = JSON.stringify(receipt);
    if (!groupedReceipts.has(key)) groupedReceipts.set(key, { receipt, signature, copies: 1, conflict: false });
    else {
      const group = groupedReceipts.get(key);
      group.copies++;
      if (group.signature !== signature) group.conflict = true;
    }
  }
  let latency = 0n, measuredRecoveries = 0, conflictedRecoveries = 0;
  const recoveryItems = sorted(groupedReceipts.keys()).map(key => {
    const group = groupedReceipts.get(key);
    const item = measureRecovery(group.receipt, tasks, sessions, observedTasks);
    if (group.conflict) {
      conflictedRecoveries++;
      item.successorToVerifiedActionMs = { value: null, quality: 'unknown', reason: 'RECOVERY_RECEIPT_CONFLICT' };
    }
    const duration = item.successorToVerifiedActionMs;
    if (duration.quality === 'measured') { latency += BigInt(duration.value); measuredRecoveries++; }
    return { ...item, copies: group.copies };
  });
  return {
    schemaVersion: 1, records: records.length,
    scope: 'Observed reconciled events only; task-wide capture, causal savings and agent disappearance are not established.',
    phases: EFFICIENCY_PHASES.map(phase => {
      const events = phases.get(phase);
      const systems = new Map(events.map(event => {
        const provider = string(event.provider), model = string(event.model);
        return [keyOf(provider, model), { provider, model }];
      }));
      const tokenSystems = sorted(systems.keys()).map(key => systems.get(key));
      return { phase, records: events.length, metrics: metrics(events), tokenSystems,
        tokensComparable: tokenSystems.length === 1 && Boolean(tokenSystems[0].provider && tokenSystems[0].model) };
    }),
    attempts: { observed: attempts.size, missingIdentityRecords: missingAttemptRecords,
      terminalOutcomes: { succeeded: null, failed: null, abandoned: null, unknown: attempts.size },
      reason: 'ATTEMPT_TERMINAL_RECEIPTS_NOT_OBSERVED',
      items: sorted(attempts.keys()).slice(0, DETAIL_LIMIT).map(key => {
        const attempt = attempts.get(key);
        return { ...attempt, sessionIds: sorted(attempt.sessionIds), agentIds: sorted(attempt.agentIds),
          terminalOutcome: null, taskOutcome: taskCategory(tasks.get(keyOf(attempt.projectId, attempt.taskId))).category };
      }), omittedItems: Math.max(0, attempts.size - DETAIL_LIMIT) },
    tasks: { authority, snapshotComplete: authority ? outcomes.complete === true : false,
      ...(snapshotReason ? { reason: snapshotReason } : {}),
      observed: observedTasks.size, ...taskCounts, unassignedRecords, unknownProjectRecords,
      countsScope: 'Known authority classifications among observed task identities; missing outcomes are separate and are not unsuccessful tasks.',
      items: taskItems.slice(0, DETAIL_LIMIT), omittedItems: Math.max(0, taskItems.length - DETAIL_LIMIT) },
    runs: { observed: runs.size, ...runCounts,
      scope: 'Only explicitly linked run identities with matching authoritative inspections; completed is not task acceptance.' },
    recovery: { requested: recoveryReceipts.length, distinctReceipts: groupedReceipts.size,
      duplicateReceipts: recoveryReceipts.length - groupedReceipts.size, conflictedReceipts: conflictedRecoveries,
      measured: measuredRecoveries, unknown: groupedReceipts.size - measuredRecoveries,
      totalLatencyMs: measuredRecoveries ? String(latency) : null,
      items: recoveryItems.slice(0, DETAIL_LIMIT), omittedItems: Math.max(0, recoveryItems.length - DETAIL_LIMIT),
      scope: 'Sum of observed successor-to-verification intervals, not elapsed project time or disappearance downtime. Receipt clocks and source references are supplied by the observer; the endpoint matches task authority. Earliest action is not proven.' },
  };
}
