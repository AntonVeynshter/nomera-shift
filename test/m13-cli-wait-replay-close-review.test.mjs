import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile.mjs';
import { VERSION } from '../src/version.mjs';

// R7 uses the actual CLI with an injected Store and synthetic run identities.
// The existing 106-line resume control is a read-only reference, not modified.
function stringsIn(value, found = new Set()) {
  if (typeof value === 'string') found.add(value);
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) stringsIn(item, found);
  return found;
}

const taskIds = [
  ['ASCII', 'task-wait-replay'],
  ['129 ASCII units', 't'.repeat(129)],
  ['Unicode', 'Task:waiting-ø'],
  ['200 UTF-16 units', '🟢'.repeat(100)],
  ['surrounding spaces', ' task wait '],
];

for (const [idLabel, taskId, withInspection] of taskIds.flatMap(
  ([label, id]) => [true, false].map(withInspection => [label, id, withInspection]),
)) {
  const label = withInspection ? 'historical' : 'legacy';
  const suffix = idLabel === 'ASCII' ? '' : ' (' + idLabel + ')';
  test(label + ' wait replay keeps known run facts through close failure' + suffix, async t => {
    const parent = path.dirname(fileURLToPath(import.meta.url));
    const root = fs.mkdtempSync(path.join(parent, 'm13-r7-wait-replay-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const profile = initializeProject(root, { id: 'm13-wait-replay-review',
      helperPath: path.join(root, 'never-executed-helper') });
    const actor = { sessionUuid: 'fc245f7d-3d12-41df-9877-5bd3e841a4ac', name: 'Sample wait replay fixture' };
    const requestId = label + '-wait-close';
    const historicalAt = '2026-01-02T03:04:05.000Z';
    const currentAt = '2026-12-10T12:00:00.000Z';
    const instance = { runnerKind: 'test-double', runnerId: 'synthetic-only',
      processId: null, startFingerprint: 'fixture' };
    const run = { runId: 'run-historical', attemptId: 'attempt-historical',
      resourceId: 'resource-fixture', receiptRef: 'receipt:historical-wait',
      instance, shiftVersion: VERSION };
    const inspection = {
      schemaVersion: 1, projectId: profile.projectId, taskId,
      ...run, taskRevision: 7, assignmentId: 'assignment-original',
      initiatingSessionId: actor.sessionUuid, commandRef: 'commands/fixture.json',
      commandDigest: 'a'.repeat(64), state: 'running', runnerState: 'running',
      createdAt: historicalAt, startedAt: historicalAt, observedAt: historicalAt,
      outcome: { exitCode: null, signal: null, resultRef: 'artifact.txt' },
    };
    const nextAction = 'Inspect the existing operation';
    const historicalTask = {
      id: taskId, projectId: profile.projectId, revision: 8, state: 'waiting',
      title: 'Historical wait review', role: null, resource: run.resourceId,
      assignmentGeneration: 1,
      assignment: { id: 'assignment-original', generation: 1, holder: actor,
        expiresAt: '2026-12-10T18:00:00.000Z' },
      comments: [], blocker: null, nextAction,
      run: { ...structuredClone(run), state: withInspection ? 'running' : 'uninspected',
        linkedAt: historicalAt, inspection: withInspection ? structuredClone(inspection) : null },
      lastConfirmed: withInspection ? { action: 'operation_running', factualAt: historicalAt,
        observedAt: historicalAt, recordedAt: historicalAt, evidence: run.receiptRef,
        runId: run.runId, by: actor } : null,
    };
    const currentTask = structuredClone(historicalTask);
    currentTask.revision = 12;
    currentTask.run.state = 'completed';
    currentTask.run.inspection = { ...structuredClone(inspection), state: 'completed',
      runnerState: 'succeeded', observedAt: currentAt, finishedAt: currentAt };
    currentTask.lastConfirmed = { action: 'operation_completed', factualAt: currentAt,
      observedAt: currentAt, recordedAt: currentAt, evidence: run.receiptRef, runId: run.runId, by: actor };
    const retainedInput = { run: structuredClone(run), nextAction, release: false,
      ...(withInspection ? { inspection: structuredClone(inspection) } : {}) };
    const retained = {
      requestId, digest: 'a'.repeat(64), operation: 'wait', at: historicalAt,
      request: { projectId: profile.projectId, operation: 'wait', targetId: historicalTask.id,
        actor, expectedRevision: 7, assignmentId: historicalTask.assignment.id, input: retainedInput },
      result: { task: historicalTask, eventSeq: 19, requestId },
    };
    const calls = { opens: 0, inspections: 0, launches: 0, waits: 0, closes: 0 };
    let lookup, selected, captured;
    const result = await runCLI(['task', 'wait', historicalTask.id, '--project', root,
      '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', requestId,
      '--run', run.runId, '--receipt', run.receiptRef, '--next', nextAction], {
      cwd: root, env: {},
      async inspect() { calls.inspections++; throw new Error('Replay must not inspect again'); },
      async launch() { calls.launches++; throw new Error('Replay must not launch'); },
      openStore() {
        calls.opens++;
        return {
          getTask(id) { selected = id; return structuredClone(currentTask); },
          getRequest(id) { lookup = id; return structuredClone(retained); },
          waitTask(id, input, context, options) {
            calls.waits++;
            captured = structuredClone({ id, input, context, options });
            return { result: structuredClone(retained.result), replayed: true };
          },
          close() { calls.closes++; throw new Error('Synthetic close failure after confirmed wait replay'); },
        };
      },
    });
    const reply = JSON.parse(result.output);
    assert.deepEqual(calls, { opens: 1, inspections: 0, launches: 0, waits: 1, closes: 1 });
    assert.equal(lookup, requestId);
    assert.equal(selected, undefined, 'Replay must not read the current task');
    assert.equal(captured.id, historicalTask.id);
    assert.deepEqual(captured.input, retained.request.input);
    assert.deepEqual(captured.context, { requestId, actor, expectedRevision: 7,
      assignmentId: historicalTask.assignment.id });
    assert.equal(captured.options.includeOutcome, true);
    assert.equal(fs.existsSync(profile.dbPath), false);
    assert.equal(result.exitCode, 1);
    assert.equal(reply.error?.code, 'STORE_CLOSE_FAILED');
    assert.equal(reply.requestId, requestId);
    assert.equal(reply.committed, true);
    assert.equal(reply.replayed, true);
    const known = stringsIn(reply);
    assert.equal(known.has(currentAt), false, 'Do not substitute the newer task observation');
    if (!withInspection) {
      for (const field of ['runState', 'runnerState', 'observedAt', 'observationRef'])
        assert.equal(Object.hasOwn(reply, field), false, 'Legacy replay must not invent ' + field);
    }
    const preserved = { runId: known.has(run.runId), receiptRef: known.has(run.receiptRef),
      ...(withInspection ? { historicalAt: known.has(historicalAt) } : {}) };
    t.diagnostic(JSON.stringify({ kind: 'm13-wait-replay-close-review', case: label,
      node: process.version, calls, replayed: reply.replayed,
      originalRevision: captured.context.expectedRevision, currentRevision: currentTask.revision,
      preserved, reply }));
    assert.deepEqual(preserved, { runId: true, receiptRef: true,
      ...(withInspection ? { historicalAt: true } : {}) },
    'Retain the known historical operation facts without a fresh observation');
  });
}
