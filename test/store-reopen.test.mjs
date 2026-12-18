import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { recommendRoleTask } from '../src/roles.mjs';
import { joinRole } from '../src/role-join.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
  ...extra,
});

function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false, 'The committed reply is a short receipt.');
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t, { rolePolicies } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-store-reopen-'));
  const handles = new Set(), actor = person('Original task holder');
  const coordinator = person('Configured reopen coordinator'), reviewer = person('Independent fixture reviewer');
  let time = 2000000000000;
  t.after(() => {
    const errors = [];
    for (const handle of handles) { try { handle.close(); } catch (error) { errors.push(error); } }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Reopen fixture cleanup failed.');
  });
  const bytes = Buffer.from('Temporary acceptance evidence for the reopen transition.\n');
  const proof = { ref: 'fixture:reopen-proof', realPath: join(directory, 'proof.txt'),
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  writeFileSync(proof.realPath, bytes);
  const settings = {
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'reopen-fixture', leaseMs: 10000, now: () => time, rolePolicies,
    authorize: ({ action, actor: caller }) => {
      if (['reopen', 'cancel', 'edit', 'author_acceptance'].includes(action)) {
        return caller.sessionUuid === coordinator.sessionUuid;
      }
      if (action === 'technical_review') return caller.sessionUuid === reviewer.sessionUuid;
      if (['finish', 'launch'].includes(action)) return true;
      return undefined;
    },
    inspectReviewEvidence: () => ({ ...proof }),
    verifyEvidence: ({ verification, reviewRecord }) => readFileSync(proof.realPath).equals(bytes) &&
      (verification?.ref === proof.ref || Boolean(reviewRecord &&
        verification?.ref === reviewRecord.ref && reviewRecord.artifact.sha256 === proof.sha256)),
    verifyInspection: () => true,
  };
  const open = extra => {
    const store = openStore({ ...settings, initialize: false, ...extra });
    handles.add(store);
    return store;
  };
  const store = open({ initialize: true });
  assert.equal(readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const create = (input = {}) => committedTask(store, store.createTask({
    title: 'Reopening fixture', source: 'fixture:reopen', nextAction: 'Original task checkpoint.',
    acceptance: { criterion: { type: 'manual', description: 'Read the temporary evidence.' },
      requiresAuthorAcceptance: false }, ...input,
  }, context(actor)));
  const claim = (task, holder = actor) => committedTask(store, store.claimTask(task.id, {}, context(holder, task)));
  const finish = task => committedTask(store, store.finishTask(task.id, { verification: { ref: proof.ref } },
    context(actor, task)));
  const complete = input => finish(claim(create(input)));
  return { store, actor, coordinator, reviewer, proof, create, claim, finish, complete, open,
    dbPath: settings.dbPath, leaseMs: settings.leaseMs, now: () => time,
    advance: delta => { time += delta; },
    closeAll: () => { for (const handle of handles) handle.close(); handles.clear(); } };
}

function durable(store, taskId) {
  return { task: store.getTask(taskId), events: store.events({ taskId, limit: 1000 }).items };
}

function refused(store, task, input, request, code) {
  const before = durable(store, task.id);
  assert.throws(() => store.reopenTask(task.id, input, request), { code });
  assert.deepEqual(durable(store, task.id), before, 'Refusal must not change the task or its history.');
  assert.equal(store.getRequest(request.requestId), null, 'Refusal must not create a success receipt.');
}

function observeRun(f, task, state) {
  // Trusted Store-domain observation only; this fixture never launches a process.
  const run = { runId: 'reopen-run-' + randomUUID(), resourceId: task.resource,
    receiptRef: 'fixture:reopen-run', assignmentId: task.assignment.id,
    initiatingSessionId: f.actor.sessionUuid };
  return committedTask(f.store, f.store.waitTask(task.id, {
    run, ...(state === 'uninspected' ? {} : {
      inspection: { ...run, state, observedAt: new Date(f.now()).toISOString() },
    }), nextAction: 'Inspect the existing fixture operation.', release: false,
  }, context(f.actor, task)));
}

test('reopening accepted work clears current acceptance and ownership but preserves the recorded facts', t => {
  const f = fixture(t);
  let task = f.claim(f.create({ role: 'reviewed-work',
    acceptance: { criterion: { type: 'manual', description: 'Read the recorded evidence.' },
      requiresAuthorAcceptance: true } }));
  task = committedTask(f.store, f.store.commentTask(task.id, { text: 'Keep this historical note.' }, context(f.actor, task)));
  const reviewed = f.store.reviewTask(task.id, {
    decision: 'accepted', artifactRef: f.proof.ref, rationale: 'Read the actual fixture evidence.',
  }, context(f.reviewer, task));
  const reviewedTask = committedTask(f.store, reviewed);
  task = committedTask(f.store, f.store.finishTask(task.id, { verification: { ref: 'review:' + reviewed.requestId } },
    context(f.actor, reviewedTask)));
  task = committedTask(f.store, f.store.recordAuthorAcceptance(task.id, { decision: 'accepted', evidence: 'fixture:author-decision' },
    context(f.coordinator, task)));
  assert.equal(task.state, 'completed');
  assert.ok(task.currentTechnicalReview && task.lastVerified && task.authorAcceptance);
  f.advance(f.leaseMs + 1);
  const request = context(f.coordinator, task);
  const result = f.store.reopenTask(task.id, { reason: 'The accepted requirement changed.' }, request);
  const changed = committedTask(f.store, result);
  assert.equal(changed.state, 'open');
  assert.equal(changed.assignment, null);
  assert.equal(changed.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(changed.currentTechnicalReview, undefined);
  for (const field of ['lastVerified', 'evidence', 'authorAcceptance', 'lastConfirmed']) {
    assert.equal(changed[field], null, 'Current acceptance must be cleared: ' + field);
  }
  for (const field of ['acceptance', 'title', 'source', 'role', 'resource', 'dependencies', 'comments', 'runHistory']) {
    assert.deepEqual(changed[field], task[field], 'Reopening must retain ' + field);
  }
  assert.ok(changed.nextAction.length > 0, 'Reason alone must leave an actionable checkpoint.');
  const event = f.store.events({ taskId: task.id }).items.at(-1);
  assert.equal(event.action, 'reopen');
  assert.equal(event.seq, result.eventSeq);
  assert.deepEqual(event.details.previousAssignment, task.assignment);
  assert.deepEqual(event.details.previousAcceptance.currentTechnicalReview, task.currentTechnicalReview);
  assert.deepEqual(event.details.previousAcceptance.lastVerified, task.lastVerified);
  assert.deepEqual(event.details.previousAcceptance.authorAcceptance, task.authorAcceptance);
  assert.equal(event.details.previousAcceptance.evidence, task.evidence);
  assert.equal(event.details.previousNextAction, task.nextAction);
  assert.deepEqual(f.store.getRequest(request.requestId).result, result);
  const staleHolderRequest = context(f.actor, changed, {
    assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
    expectedRenewalNumber: task.assignment.renewalNumber,
  });
  assert.throws(() => f.store.renewTask(task.id, {
    progress: 'Old ownership cannot return.', evidence: 'fixture:stale-holder',
  }, staleHolderRequest), { code: 'STALE_ASSIGNMENT' });
  assert.equal(f.store.getRequest(staleHolderRequest.requestId), null);
});

test('awaiting-author work reopens without accepting it and accepts an optional next action', t => {
  const f = fixture(t);
  const task = f.complete({ acceptance: { criterion: 'Await author decision.', requiresAuthorAcceptance: true } });
  assert.equal(task.state, 'awaiting_author');
  const nextAction = 'Review the revised requirement before claiming work.';
  const result = f.store.reopenTask(task.id, { reason: 'Author requested a different result.', nextAction },
    context(f.coordinator, task));
  const changed = committedTask(f.store, result);
  assert.equal(changed.state, 'open');
  assert.equal(changed.nextAction, nextAction);
  assert.equal(changed.assignment, null);
  assert.equal(changed.lastVerified, null);
  assert.equal(changed.evidence, null);
  assert.equal(changed.authorAcceptance, null);
  assert.equal(changed.acceptance.requiresAuthorAcceptance, true);
});

test('reopening cancellation preserves cancellation history and the explicit unassigned generation', t => {
  const f = fixture(t);
  let task = f.create();
  task = committedTask(f.store, f.store.editTask(task.id, { blocker: 'Administrative decision still pending.' },
    context(f.coordinator, task)));
  task = committedTask(f.store, f.store.cancelTask(task.id, { reason: 'This work was no longer needed.' },
    context(f.coordinator, task)));
  assert.equal(task.assignment, null);
  const cancelled = task;
  const result = f.store.reopenTask(task.id, { reason: 'The work is needed again.', nextAction: '' },
    context(f.coordinator, task));
  const changed = committedTask(f.store, result);
  assert.equal(changed.state, 'open');
  assert.equal(changed.assignment, null);
  assert.equal(changed.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(changed.cancellation, null);
  assert.equal(changed.blocker, cancelled.blocker, 'Reopening cannot clear an administrative blocker.');
  assert.equal(changed.nextAction, '', 'The optional next action retains the M02 string contract.');
  const events = f.store.events({ taskId: task.id }).items;
  assert.ok(events.some(event => event.action === 'cancel' && event.details.reason === 'not_relevant'));
  assert.deepEqual(events.at(-1).details.previousCancellation, cancelled.cancellation);
  const stale = context(f.coordinator, changed, { assignmentGeneration: cancelled.assignmentGeneration });
  assert.throws(() => f.store.claimTask(task.id, {}, stale), { code: 'STALE_ASSIGNMENT' });
  assert.equal(f.store.getRequest(stale.requestId), null);
});

for (const state of ['running', 'unknown', 'uninspected']) {
  test('reopening preserves ' + state + ' run custody and cannot admit a duplicate operation', t => {
    const f = fixture(t);
    const resource = 'reopen-resource-' + randomUUID();
    let task = observeRun(f, f.claim(f.create({ resource })), state);
    task = committedTask(f.store, f.store.cancelTask(task.id, { reason: 'Pause this requirement while its operation remains observable.' },
      context(f.coordinator, task)));
    const before = task;
    const reopened = committedTask(f.store, f.store.reopenTask(task.id, { reason: 'Resume responsibility for the same operation.' },
      context(f.coordinator, task)));
    assert.equal(reopened.state, 'open');
    assert.equal(reopened.assignment, null);
    assert.equal(reopened.assignmentGeneration, before.assignmentGeneration + 1);
    for (const field of ['run', 'runHistory', 'resource', 'blocker', 'lastConfirmed']) {
      assert.deepEqual(reopened[field], before[field], 'Reopening must preserve ' + field);
    }
    const event = f.store.events({ taskId: task.id }).items.at(-1);
    assert.deepEqual(event.details.previousRun, before.run);
    assert.equal(event.details.retainedRunId, before.run.runId);
    assert.equal(event.details.archivedRunId, null);
    const contender = f.create({ resource });
    const contenderRequest = context(person('Other resource claimant'), contender);
    assert.throws(() => f.store.claimTask(contender.id, {}, contenderRequest), { code: 'RESOURCE_BUSY' });
    assert.equal(f.store.getRequest(contenderRequest.requestId), null);
    const successor = person('New task holder');
    const claimed = f.claim(reopened, successor);
    assert.notEqual(claimed.assignment.id, before.assignment.id);
    const launchRequest = context(successor, claimed);
    const beforeLaunch = durable(f.store, task.id);
    assert.throws(() => f.store.authorizeLaunchTask(task.id, { reservation: {} }, launchRequest),
      { code: 'RUN_CONFLICT' });
    assert.deepEqual(durable(f.store, task.id), beforeLaunch);
    assert.equal(f.store.getRequest(launchRequest.requestId), null);
  });
}

for (const state of ['completed', 'failed']) {
  test('reopening archives a known ' + state + ' run with its original facts', t => {
    const f = fixture(t);
    let task = observeRun(f, f.claim(f.create({ resource: 'closed-run-' + randomUUID() })), state);
    task = committedTask(f.store, f.store.cancelTask(task.id, { reason: 'Retire the old requirement.' },
      context(f.coordinator, task)));
    const result = f.store.reopenTask(task.id, { reason: 'A new requirement needs work.' },
      context(f.coordinator, task));
    const changed = committedTask(f.store, result);
    assert.equal(changed.run, null);
    assert.equal(changed.resource, task.resource);
    assert.equal(changed.blocker, task.blocker);
    assert.equal(changed.runHistory.length, task.runHistory.length + 1);
    assert.deepEqual(changed.runHistory.slice(0, -1), task.runHistory);
    const archived = changed.runHistory.at(-1);
    for (const [field, value] of Object.entries(task.run)) assert.deepEqual(archived[field], value);
    assert.equal(archived.reason, 'reopened');
    assert.equal(archived.archivedAt, new Date(f.now()).toISOString());
    const event = f.store.events({ taskId: task.id }).items.at(-1);
    assert.equal(event.details.archivedRunId, task.run.runId);
    assert.equal(event.details.retainedRunId, null);
  });
}

test('reopening requires an explicit configured grant and refuses nonterminal states', t => {
  const f = fixture(t), completed = f.complete();
  const noGrant = f.open({ authorize: undefined });
  refused(noGrant, completed, { reason: 'Missing configured authority.' },
    context(f.coordinator, completed), 'NOT_AUTHORIZED');
  const denied = f.open({ authorize: ({ action }) => action === 'reopen' ? false : undefined });
  refused(denied, completed, { reason: 'Explicitly denied.' },
    context(f.coordinator, completed), 'NOT_AUTHORIZED');
  refused(f.store, completed, { reason: 'A former holder is not a reopen coordinator.' },
    context(f.actor, completed), 'NOT_AUTHORIZED');
  let task = f.create({ resource: 'nonterminal-' + randomUUID() });
  refused(f.store, task, { reason: 'Already open.' }, context(f.coordinator, task), 'NOT_REOPENABLE');
  task = f.claim(task);
  refused(f.store, task, { reason: 'In progress.' }, context(f.coordinator, task), 'NOT_REOPENABLE');
  task = observeRun(f, task, 'running');
  refused(f.store, task, { reason: 'Still waiting.' }, context(f.coordinator, task), 'NOT_REOPENABLE');
  task = committedTask(f.store, f.store.resumeTask(task.id, { inspection: {
    ...task.run, state: 'unknown', observedAt: new Date(f.now()).toISOString(),
  } }, context(f.actor, task)));
  refused(f.store, task, { reason: 'Still blocked.' }, context(f.coordinator, task), 'NOT_REOPENABLE');
});

test('reopening rejects stale ownership, revision and invalid input without partial writes', t => {
  const f = fixture(t), task = f.complete();
  const input = { reason: 'Valid reopening reason.' };
  for (const [extra, code] of [
    [{ expectedRevision: task.revision - 1 }, 'REVISION_CONFLICT'],
    [{ assignmentId: randomUUID() }, 'STALE_ASSIGNMENT'],
    [{ assignmentGeneration: task.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT'],
    [{ assignmentGeneration: undefined }, 'INVALID_INPUT'],
    [{ assignmentGeneration: -1 }, 'INVALID_INPUT'],
  ]) refused(f.store, task, input, context(f.coordinator, task, extra), code);
  for (const invalid of [{}, { reason: '' }, { reason: '   ' }, { reason: 'x'.repeat(10001) },
    { reason: 'Valid', nextAction: null }, { reason: 'Valid', nextAction: 'x'.repeat(10001) },
    { reason: 'Valid', state: 'open' }, { ...input, assignmentGeneration: task.assignmentGeneration }]) {
    refused(f.store, task, invalid, context(f.coordinator, task), 'INVALID_INPUT');
  }
  const unassigned = f.create();
  const cancelled = committedTask(f.store, f.store.cancelTask(unassigned.id, { reason: 'Temporary cancellation.' },
    context(f.coordinator, unassigned)));
  refused(f.store, cancelled, input,
    context(f.coordinator, cancelled, { assignmentGeneration: cancelled.assignmentGeneration + 1 }), 'STALE_ASSIGNMENT');
});

test('durable reopen replay after a later claim preserves the original receipt and current owner', t => {
  const f = fixture(t), task = f.complete();
  const input = { reason: 'Reopen exactly this recorded requirement.' }, request = context(f.coordinator, task);
  const fresh = f.store.reopenTask(task.id, input, request, { includeOutcome: true });
  assert.equal(fresh.replayed, false);
  const receipt = f.store.getRequest(request.requestId);
  assert.equal(receipt.operation, 'reopen');
  const originalIntent = { projectId: 'reopen-fixture', operation: 'reopen', targetId: task.id,
    actor: { ...request.actor, role: request.actor.role ?? null }, expectedRevision: request.expectedRevision,
    assignmentId: request.assignmentId, assignmentGeneration: request.assignmentGeneration, input };
  assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON(originalIntent)).digest('hex'));
  assert.equal(receipt.result.actorId, f.coordinator.sessionUuid);
  assert.deepEqual(receipt.result, fresh.result);
  const current = f.claim(committedTask(f.store, fresh.result), person('Later task owner'));
  f.closeAll();
  f.advance(f.leaseMs + 1);
  const reopened = f.open({ authorize: () => false });
  const before = durable(reopened, task.id);
  const replay = reopened.reopenTask(task.id, input, request, { includeOutcome: true });
  assert.deepEqual(replay, { result: fresh.result, replayed: true });
  assert.deepEqual(reopened.getTask(task.id), current);
  assert.deepEqual(reopened.getRequest(request.requestId), receipt);
  assert.deepEqual(durable(reopened, task.id), before);
  assert.throws(() => reopened.reopenTask(task.id, { reason: 'Changed request intent.' }, request),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.throws(() => reopened.reopenTask(task.id, input,
    { ...request, assignmentGeneration: task.assignmentGeneration + 1 }), { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(durable(reopened, task.id), before);
});

test('reopening refuses the generation ceiling in the actual SQLite authority', t => {
  const f = fixture(t), task = f.complete();
  f.closeAll();
  // Seed the finite numeric boundary in the real SQLite fixture; no alternate
  // storage adapter or simulated commit is used by the operation under test.
  const db = new DatabaseSync(f.dbPath);
  try {
    const row = db.prepare('SELECT json FROM tasks WHERE id=?').get(encodeSqlString(task.id));
    const stored = JSON.parse(row.json);
    stored.assignmentGeneration = Number.MAX_SAFE_INTEGER;
    stored.assignment.generation = Number.MAX_SAFE_INTEGER;
    db.prepare('UPDATE tasks SET json=? WHERE id=?').run(JSON.stringify(stored), encodeSqlString(task.id));
  } finally { db.close(); }
  const reopened = f.open(), boundary = reopened.getTask(task.id);
  refused(reopened, boundary, { reason: 'There is no representable next generation.' },
    context(f.coordinator, boundary), 'ASSIGNMENT_GENERATION_EXHAUSTED');
});

for (const blocker of ['Administrative decision still pending.', 'reconciliation_required']) {
  test('reopened tasks retain administrative blockers without hiding ready work: ' + blocker, t => {
    const registry = [{ id: 'reopen-critical', criticality: 'critical', capacity: 1 }];
    const f = fixture(t, { rolePolicies: Object.fromEntries(registry.map(role => [role.id, role])) });
    const profile = { projectId: 'reopen-fixture', roles: registry, storage: { adapter: 'sqlite' } };
    let blocked = f.create({ role: 'reopen-critical', priority: 0 });
    blocked = committedTask(f.store, f.store.editTask(blocked.id, { blocker },
      context(f.coordinator, blocked)));
    blocked = committedTask(f.store, f.store.cancelTask(blocked.id, { reason: 'Requirement postponed.' },
      context(f.coordinator, blocked)));
    blocked = committedTask(f.store, f.store.reopenTask(blocked.id, { reason: 'Requirement is needed again.' },
      context(f.coordinator, blocked)));
    assert.equal(blocked.state, 'open');
    assert.equal(blocked.blocker, blocker);
    assert.equal(blocked.blockerOrigin, 'administrative');
    assert.equal(blocked.assignment, null);
    const ready = f.create({ role: 'reopen-critical', priority: 1 });
    const before = durable(f.store, blocked.id), refusedClaim = context(f.actor, blocked);
    assert.throws(() => f.store.claimTask(blocked.id, {}, refusedClaim), { code: 'TASK_BLOCKED' });
    assert.equal(f.store.getRequest(refusedClaim.requestId), null);
    assert.equal(f.store.nextTask({ actor: f.actor }).id, ready.id);
    assert.equal(f.store.nextTask().id, ready.id, 'Anonymous selection must also skip the blocker.');
    const view = f.store.getRoleContext(['reopen-critical'], { actor: f.actor });
    assert.equal(view.candidates[0].task.id, ready.id);
    assert.equal(recommendRoleTask(view.tasks, registry, {
      now: f.now(), actor: f.actor, candidates: view.candidates,
    }).task.id, ready.id);
    assert.deepEqual(durable(f.store, blocked.id), before, 'Advice and refusal are read-only.');
    const requestId = randomUUID();
    const joined = joinRole(f.store, profile, { requestId }, f.actor, {
      operationContext: createExecutionContext({ deadlineMs: 10000 }),
    });
    const receipt = joined.outcome.result;
    assert.equal(receipt.target.id, ready.id);
    const claimed = committedTask(f.store, receipt);
    assert.equal(claimed.assignment.holder.sessionUuid, f.actor.sessionUuid);
    assert.deepEqual(f.store.getRequest(requestId).result, receipt);
    assert.deepEqual(durable(f.store, blocked.id), before, 'Joining ready work preserves the blocked task.');
  });
}
