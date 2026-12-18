import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { importStore } from '../src/sqlite-import.mjs';
import { summarizeRoles, recommendRoleTask } from '../src/roles.mjs';

const NOW = 2_000_000_000_000;
const ROLE = 'delivery';
const REGISTRY = [{ id: ROLE, criticality: 'critical', capacity: 1 }];
const PROOF = 'Actual temporary task-domain completion evidence.\n';
const context = (actor, task) => ({ requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t, state, expiry) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-history-capacity-review-')));
  const sourcePath = join(directory, 'source.sqlite'), dbPath = join(directory, 'received.sqlite');
  const projectId = 'history-capacity-review';
  const proofFile = join(directory, 'proof.txt');
  writeFileSync(proofFile, PROOF);
  const holder = { sessionUuid: randomUUID(), name: 'Historical fixture holder' };
  const recipient = { sessionUuid: randomUUID(), name: 'New independent worker' };
  const handles = new Set();
  t.after(() => {
    const errors = [];
    for (const handle of handles) { try { handle.close(); } catch (error) { errors.push(error); } }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'History-capacity fixture cleanup failed.');
  });
  const settings = { adapter: 'sqlite', projectId, leaseMs: 10000, now: () => NOW,
    rolePolicies: { [ROLE]: { capacity: 1 } },
    authorize: ({ action }) => ['cancel', 'finish', 'takeover'].includes(action) ? true : undefined,
    verifyEvidence: ({ verification }) => verification?.ref === 'fixture:actual-proof'
      && readFileSync(proofFile, 'utf8') === PROOF,
    // Domain observation only: this test never starts a machine process.
    verifyInspection: () => true,
  };
  const source = openStore({ ...settings, dbPath: sourcePath, initialize: true });
  handles.add(source);
  let history = committedTask(source, source.createTask({ id: 'historical-task', title: 'Known historical responsibility',
    role: ROLE, resource: 'historical-resource',
    acceptance: { criterion: { type: 'manual', description: 'Read the actual fixture proof.' },
      requiresAuthorAcceptance: state === 'awaiting_author' },
  }, context(holder)));
  history = committedTask(source, source.claimTask(history.id, {}, context(holder, history)));
  if (state === 'awaiting_author') {
    history = committedTask(source, source.finishTask(history.id, { verification: { ref: 'fixture:actual-proof' } },
      context(holder, history)));
  } else if (state === 'cancelled') {
    const run = { runId: 'original-unknown-run', resourceId: history.resource,
      receiptRef: 'fixture:retained-run', assignmentId: history.assignment.id,
      initiatingSessionId: holder.sessionUuid };
    history = committedTask(source, source.waitTask(history.id, { run,
      inspection: { ...run, state: 'unknown', observedAt: new Date(NOW).toISOString() },
      nextAction: 'Reconcile the same original operation.', release: false,
    }, context(holder, history)));
    history = committedTask(source, source.cancelTask(history.id, { reason: 'Work is no longer needed; retain the unknown operation.' },
      context(holder, history)));
  }
  assert.equal(history.state, state, 'Known state must come from the supported Store transition.');
  assert.ok(history.assignment, 'The fixture must retain historical assignment identity.');
  source.close(); handles.delete(source);
  const exporter = createSqliteClient({ dbPath: sourcePath, projectId });
  let document;
  try { document = exporter.call('export'); } finally { exporter.close(); }
  assert.equal(document.format, 'shift.sqlite-export.v5');
  const originals = structuredClone(document.receipts);
  assert.equal(originals.length, state === 'cancelled' ? 4 : state === 'awaiting_author' ? 3 : 2);
  const incomplete = value => {
    if (expiry === 'missing') delete value.expiresAt;
    else value.expiresAt = 'not-a-date';
  };
  // Model an incomplete retained expiry on the task and resource, never on
  // the original receipt: its expiresAt is the 24-hour replay deadline.
  for (const { task } of document.tasks) {
    if (task.assignment?.id === history.assignment.id) incomplete(task.assignment);
  }
  for (const entry of document.resources) {
    if (entry.record.assignmentId === history.assignment.id) incomplete(entry.record);
  }
  assert.deepEqual(document.receipts, originals);
  assert.deepEqual(importStore({ dbPath, projectId, data: document }), { projectId, imported: true });
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const store = openStore({ ...settings, dbPath, now: () => NOW + 1 });
  handles.add(store);
  for (const original of originals) {
    assert.deepEqual(store.getRequest(original.requestId).result, original);
  }
  const retained = store.getTask(history.id);
  assert.equal(retained.assignment.expiresAt, expiry === 'missing' ? undefined : 'not-a-date');
  assert.equal(retained.state, state);
  assert.equal(retained.assignment.id, history.assignment.id);
  assert.equal(retained.assignmentGeneration, history.assignmentGeneration);
  assert.deepEqual(retained.run, history.run);
  const candidate = committedTask(store, store.createTask({ id: 'new-independent-task', title: 'Fresh independent work',
    role: ROLE, resource: 'independent-resource', acceptance: 'Fixture independent result.',
  }, context(recipient)));
  return { store, retained, candidate, recipient };
}

function observe(f) {
  const next = f.store.nextTask({ actor: f.recipient, includeExpired: true });
  const view = f.store.getRoleContext([ROLE], { actor: f.recipient, includeExpired: true });
  const options = { now: Date.parse(view.observedAt), actor: f.recipient };
  const row = summarizeRoles(view.tasks, REGISTRY, options).find(item => item.id === ROLE);
  const advice = recommendRoleTask(view.tasks, REGISTRY, { ...options, candidates: view.candidates });
  return { next, view, row, advice };
}

for (const state of ['awaiting_author', 'cancelled']) {
  for (const expiry of ['missing', 'invalid']) {
    test(state + ' with ' + expiry + ' historical expiry keeps role advice consistent with actual admission', t => {
      const f = fixture(t, state, expiry), events = f.store.events({ limit: 1000 });
      const { next, view, row, advice } = observe(f);
      assert.equal(next?.id, f.candidate.id, 'Store next must expose the independent eligible task.');
      assert.equal(view.candidates[0].task?.id, f.candidate.id);
      assert.deepEqual(f.store.getTask(f.retained.id), f.retained);
      assert.deepEqual(f.store.getTask(f.candidate.id), f.candidate);
      assert.deepEqual(f.store.events({ limit: 1000 }), events, 'Read projections must not mutate authority.');
      const request = context(f.recipient, f.candidate);
      const receipt = f.store.claimTask(f.candidate.id, {}, request);
      const claimed = committedTask(f.store, receipt);
      assert.equal(claimed.id, f.candidate.id);
      assert.equal(receipt.result.assignmentId, claimed.assignment.id);
      assert.equal(claimed.assignment.holder.sessionUuid, f.recipient.sessionUuid);
      assert.deepEqual(f.store.getRequest(request.requestId).result, receipt);
      assert.deepEqual(f.store.getTask(f.retained.id), f.retained, 'The historical assignment and original run stay unchanged.');
      t.diagnostic(JSON.stringify({ state, expiry, storeNext: next.id,
        storeCandidate: view.candidates[0].task.id, summaryStatus: row.status,
        availableSlots: row.availableSlots, unknownAssignments: row.unknownAssignments,
        roleAdvice: advice?.task.id ?? null, actualClaim: claimed.id,
        claimedGeneration: claimed.assignmentGeneration, historicalState: f.retained.state,
        retainedRun: f.retained.run?.runId ?? null }));
      assert.equal(advice?.task.id, next.id, 'Role advice must not suppress a task the same authority admits into a free productive seat.');
      assert.equal(row.availableSlots, 1, 'Known nonproductive history consumes no productive seat.');
      assert.equal(row.openTasks.find(task => task.id === f.retained.id).assignmentState, 'unknown',
        'Unknown historical assignment facts remain visible.');
    });
  }
}

for (const expiry of ['missing', 'invalid']) {
  test('productive imported ' + expiry + ' expiry still blocks both advice and fresh claim', t => {
    const f = fixture(t, 'in_progress', expiry), events = f.store.events({ limit: 1000 });
    const { next, row, advice } = observe(f);
    assert.equal(next, null);
    assert.equal(row.status, 'unknown');
    assert.equal(row.availableSlots, null);
    assert.equal(advice, null);
    const request = context(f.recipient, f.candidate);
    assert.throws(() => f.store.claimTask(f.candidate.id, {}, request), { code: 'ROLE_OCCUPANCY_UNKNOWN' });
    assert.equal(f.store.getRequest(request.requestId), null);
    assert.deepEqual(f.store.getTask(f.retained.id), f.retained);
    assert.deepEqual(f.store.getTask(f.candidate.id), f.candidate);
    assert.deepEqual(f.store.events({ limit: 1000 }), events);
    t.diagnostic(JSON.stringify({ state: 'in_progress', expiry, storeNext: null,
      summaryStatus: row.status, availableSlots: row.availableSlots, roleAdvice: null,
      actualClaimRefusal: 'ROLE_OCCUPANCY_UNKNOWN' }));
  });
}
