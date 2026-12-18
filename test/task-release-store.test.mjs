import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { createWriterTrace, phaseCounts } from './support/sqlite-writer-trace.mjs';

// Real disposable SQLite authorities, public Store mutations, no process launch.
// The two wait fixtures below are synthetic domain observations, not runtime proof.
const person = name => ({ sessionUuid: randomUUID(), name, role: null });
const legacyContext = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null } : {}),
  ...extra,
});
const observedContext = (actor, task, extra = {}) => ({
  ...legacyContext(actor, task), assignmentGeneration: task.assignmentGeneration, ...extra,
});
const releaseContext = observedContext;
const releaseInput = (extra = {}) => ({
  reason: 'Release unused responsibility with an explicit checkpoint.',
  nextAction: 'Continue the recorded next step under a fresh assignment.',
  ...extra,
});

// Compare the original intent, not a task read after another assignment.
function assertIntent(f, receipt, operation, targetId, input, ctx) {
  const intent = { projectId: f.settings.projectId, operation, targetId, actor: ctx.actor,
    expectedRevision: ctx.expectedRevision ?? null, assignmentId: ctx.assignmentId ?? null,
    assignmentGeneration: ctx.assignmentGeneration, input };
  const digest = createHash('sha256').update(canonicalJSON(intent)).digest('hex');
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.digest, digest);
  assert.equal(receipt.result.digest, digest);
}

function fixture(t) {
  const directory = mkdtempSync(join(realpathSync.native(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || tmpdir()), 'shift-release-store-'));
  const handles = [];
  let utc = 2000000000000;
  const settings = {
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'release-store-fixture', leaseMs: 60000, now: () => utc,
  };
  const open = options => {
    const store = openStore({ ...settings, ...options });
    handles.push(store);
    return store;
  };
  t.after(() => {
    const errors = [];
    for (const store of handles.toReversed()) {
      try { store.close(); } catch (error) { errors.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Release fixture cleanup failed.');
  });
  const store = open({ initialize: true });
  assert.equal(readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const actor = person('Native release holder');
  const createInput = extra => ({
    id: 'release-' + randomUUID(), title: 'Preserve responsibility and release an unused seat',
    acceptance: 'Keep the receipt, checkpoint and any existing operation custody.', ...extra,
  });
  const committedTask = receipt => {
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    assert.equal(receipt.target.kind, 'task');
    const task = store.getTask(receipt.target.id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  const create = extra => committedTask(store.createTask(createInput(extra), legacyContext(actor)));
  const claim = (task, who = actor) => committedTask(store.claimTask(task.id, {}, observedContext(who, task)));
  return { store, actor, open, settings, createInput, create, claim, committedTask,
    now: () => utc, advanceTo: value => { utc = value; } };
}

function resourceRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare('SELECT id,native_revision,json FROM resources ORDER BY id').all(); }
  finally { db.close(); }
}

function snapshot(f, id) {
  return {
    task: f.store.getTask(id),
    events: f.store.events({ limit: 1000 }).items,
    resources: resourceRows(f.settings.dbPath),
  };
}

function refused(f, task, input, code, ctx = releaseContext(f.actor, task), store = f.store) {
  const before = snapshot(f, task.id);
  assert.throws(() => store.releaseTask(task.id, input, ctx), { code });
  assert.deepEqual(snapshot(f, task.id), before, 'Refusal changes no task, event or resource record.');
  assert.equal(f.store.getRequest(ctx.requestId), null, 'Refusal leaves no success receipt.');
}

function retainedFields(task) {
  const { assignment, assignmentGeneration, nextAction, state, revision, updatedAt, ...retained } = task;
  return retained;
}

test('native release without a run opens the task and commits its generation and checkpoint once', t => {
  const f = fixture(t);
  const before = f.claim(f.create({ resource: 'fixture:release-without-run' }));
  assert.equal(before.state, 'in_progress');
  assert.equal(before.run, null);
  const beforeEvents = f.store.events({ limit: 1000 }).items;
  const input = releaseInput({ reason: '  Reason 🙂\n', nextAction: 'Continue after handoff.', evidence: 'fixture:release-checkpoint' });
  const ctx = releaseContext(f.actor, before);
  const originalIntent = structuredClone({ input, ctx });
  f.advanceTo(f.now() + 1000);
  const outcome = f.store.releaseTask(before.id, input, ctx, { includeOutcome: true });
  assert.equal(outcome.replayed, false);
  const result = outcome.result, released = f.committedTask(result);
  assert.equal(released.state, 'open');
  assert.equal(released.assignment, null);
  assert.equal(released.assignmentGeneration, before.assignmentGeneration + 1);
  assert.equal(released.revision, before.revision + 1);
  assert.equal(released.nextAction, input.nextAction);
  assert.equal(released.updatedAt, new Date(f.now()).toISOString());
  assert.deepEqual(retainedFields(released), { ...retainedFields(before), nextUpdate: null });
  assert.deepEqual({ input, ctx }, originalIntent);
  const events = f.store.events({ limit: 1000 }).items;
  assert.deepEqual(events.slice(0, -1), beforeEvents);
  assert.equal(events.length, beforeEvents.length + 1);
  const event = events.at(-1);
  assert.equal(event.action, 'release');
  assert.equal(event.seq, result.eventSeq);
  assert.equal(event.details.releaseAuthority, 'holder');
  assert.equal(event.details.reason, input.reason);
  assert.equal(event.details.nextAction, input.nextAction);
  assert.equal(event.details.evidence, input.evidence);
  assert.deepEqual(event.details.previousAssignment, before.assignment);
  assert.equal(event.details.previousNextAction, before.nextAction);
  assert.equal(event.details.assignmentGenerationBefore, before.assignmentGeneration);
  assert.equal(event.details.assignmentGenerationAfter, released.assignmentGeneration);
  assert.equal(event.details.assignmentBefore, before.assignment.id);
  assert.equal(event.details.assignmentAfter, null);
  const receipt = f.store.getRequest(ctx.requestId);
  assert.deepEqual(receipt.result, result);
  assert.equal(ctx.assignmentGeneration, before.assignmentGeneration);
  assertIntent(f, receipt, 'release', before.id, input, ctx);
  assert.deepEqual(f.open({ initialize: false }).getTask(before.id), released);
  const successor = f.claim(f.create({ resource: before.resource }), person('Independent resource successor'));
  assert.equal(successor.resource, before.resource, 'A release without a run frees the unused resource.');
});

test('native release rejects malformed reason, next action and evidence atomically', t => {
  const f = fixture(t), task = f.claim(f.create({ resource: 'fixture:release-input-refusal' }));
  const over = '🙂'.repeat(5000) + 'x';
  assert.equal(over.length, 10001);
  const invalid = [
    null, [], 'wrong shape', 7, {},
    { nextAction: 'Next' }, { reason: 'Reason' },
    ...['reason', 'nextAction', 'evidence'].flatMap(field =>
      [null, false, 7, {}, [], '', ' \n ', over].map(value => releaseInput({ [field]: value }))),
    releaseInput({ assignmentGeneration: task.assignmentGeneration }),
  ];
  for (const input of invalid) refused(f, task, input, 'INVALID_INPUT');
});

test('native release requires the exact revision, assignment ID and safe observed generation', t => {
  const f = fixture(t), task = f.claim(f.create()), input = releaseInput();
  const missingRevision = releaseContext(f.actor, task);
  delete missingRevision.expectedRevision;
  refused(f, task, input, 'REVISION_REQUIRED', missingRevision);
  refused(f, task, input, 'REVISION_CONFLICT', releaseContext(f.actor, task, { expectedRevision: task.revision - 1 }));
  refused(f, task, input, 'STALE_ASSIGNMENT', releaseContext(f.actor, task, { assignmentId: randomUUID() }));
  refused(f, task, input, 'STALE_ASSIGNMENT', releaseContext(f.actor, task, { assignmentId: null }));
  refused(f, task, input, 'STALE_ASSIGNMENT', releaseContext(f.actor, task, { assignmentGeneration: task.assignmentGeneration + 1 }));
  const missingGeneration = legacyContext(f.actor, task);
  refused(f, task, input, 'INVALID_INPUT', missingGeneration);
  for (const generation of [null, false, '1', -1, 0.5, Number.MAX_SAFE_INTEGER + 1, [], {}]) {
    refused(f, task, input, 'INVALID_INPUT', releaseContext(f.actor, task, { assignmentGeneration: generation }));
  }
});

test('a foreign actor or expired holder cannot obtain release coordinator authority implicitly', t => {
  const f = fixture(t), task = f.claim(f.create()), input = releaseInput();
  const foreign = person('Chief name alone is not an authorization');
  refused(f, task, input, 'NOT_AUTHORIZED', releaseContext(foreign, task));
  const denied = f.open({ initialize: false, authorize: ({ action }) => action === 'release' ? false : undefined });
  refused(f, task, input, 'NOT_AUTHORIZED', releaseContext(f.actor, task), denied);
  f.advanceTo(Date.parse(task.assignment.expiresAt));
  // The release policy requires an explicit coordinator grant outside the
  // live-holder path; an expired holder has no implicit reassign grant.
  refused(f, task, input, 'NOT_AUTHORIZED');
});

for (const expired of [false, true]) {
  test('explicit scoped coordinator releases ' + (expired ? 'expired' : 'live') + ' responsibility without impersonating its holder', t => {
    const f = fixture(t), task = f.claim(f.create()), coordinator = person('Scoped coordinator');
    const observations = [];
    const scoped = f.open({
      initialize: false,
      authorize: observation => {
        observations.push(structuredClone(observation));
        if (observation.action === 'reassign') return observation.actor.sessionUuid === coordinator.sessionUuid
          && observation.task.id === task.id;
        return undefined;
      },
    });
    if (expired) f.advanceTo(Date.parse(task.assignment.expiresAt) + 1);
    const ctx = releaseContext(coordinator, task), input = releaseInput();
    const result = scoped.releaseTask(task.id, input, ctx);
    const released = f.committedTask(result);
    assert.equal(released.assignment, null);
    assert.equal(released.assignmentGeneration, task.assignmentGeneration + 1);
    const event = f.store.events({ taskId: task.id, limit: 1000 }).items.at(-1);
    assert.equal(event.actor.sessionUuid, coordinator.sessionUuid);
    assert.equal(event.details.releaseAuthority, 'coordinator');
    assert.equal(event.details.previousAssignment.holder.sessionUuid, f.actor.sessionUuid);
    assert.equal(Object.hasOwn(event.details, 'evidence'), false);
    assert.equal(observations.filter(value => value.action === 'reassign').length, 1);
    assert.equal(observations.find(value => value.action === 'reassign').task.assignment.id, task.assignment.id);
    assert.deepEqual(f.store.getRequest(ctx.requestId).result, result);
  });
}

test('release replays its original receipt after reclaim and expiry; a changed generation conflicts', t => {
  const f = fixture(t), task = f.claim(f.create()), input = releaseInput(), ctx = releaseContext(f.actor, task);
  const original = f.store.releaseTask(task.id, input, ctx, { includeOutcome: true });
  const successor = person('Later actual holder');
  const reclaimed = f.claim(f.committedTask(original.result), successor);
  f.advanceTo(Date.parse(reclaimed.assignment.expiresAt) + 1);
  const before = snapshot(f, task.id);
  const replay = f.store.releaseTask(task.id, input, ctx, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, original.result);
  assert.deepEqual(snapshot(f, task.id), before, 'Replay cannot restore the released state or clear a later holder.');
  const receipt = f.store.getRequest(ctx.requestId);
  for (const changed of [
    { input, ctx: { ...ctx, assignmentGeneration: ctx.assignmentGeneration + 1 } },
    { input: { ...input, reason: 'A different reason is different intent.' }, ctx },
  ]) {
    assert.throws(() => f.store.releaseTask(task.id, changed.input, changed.ctx), { code: 'REQUEST_ID_CONFLICT' });
    assert.deepEqual(snapshot(f, task.id), before);
    assert.deepEqual(f.store.getRequest(ctx.requestId), receipt);
  }
});

test('native create, claim and continuation retain supplied generations and replay unchanged after release', t => {
  const f = fixture(t), createInput = f.createInput({});
  // Creation has no prior assignment; use an actually stored generation as
  // canonical-request data instead of inventing a fixture generation.
  const generationSeed = f.create({});
  const createCtx = legacyContext(f.actor, null, { assignmentGeneration: generationSeed.assignmentGeneration });
  const created = f.store.createTask(createInput, createCtx);
  const createdTask = f.committedTask(created);
  const claimCtx = observedContext(f.actor, createdTask);
  const claimed = f.store.claimTask(createdTask.id, {}, claimCtx);
  const claimedTask = f.committedTask(claimed);
  const continuationInput = { continueExisting: true };
  const continuationCtx = observedContext(f.actor, claimedTask);
  const continued = f.store.claimTask(claimedTask.id, continuationInput, continuationCtx);
  const continuedTask = f.committedTask(continued);
  assert.deepEqual(continuedTask.assignment, claimedTask.assignment, 'Continuation still neither renews nor replaces the assignment.');
  const releaseCtx = releaseContext(f.actor, continuedTask);
  const releaseBody = releaseInput();
  const released = f.committedTask(f.store.releaseTask(createdTask.id, releaseBody, releaseCtx));
  assert.equal(releaseCtx.assignmentGeneration, continuedTask.assignmentGeneration);
  assertIntent(f, f.store.getRequest(releaseCtx.requestId), 'release', createdTask.id, releaseBody, releaseCtx);
  const before = snapshot(f, createdTask.id);
  for (const [method, input, ctx, original] of [
    ['createTask', createInput, createCtx, created],
    ['claimTask', {}, claimCtx, claimed],
    ['claimTask', continuationInput, continuationCtx, continued],
  ]) {
    const receipt = f.store.getRequest(ctx.requestId);
    const creating = method === 'createTask';
    assertIntent(f, receipt, creating ? 'create' : 'claim', creating ? null : createdTask.id, input, ctx);
    const invoke = receivedContext => method === 'createTask'
      ? f.store.createTask(input, receivedContext)
      : f.store.claimTask(createdTask.id, input, receivedContext);
    assert.deepEqual(invoke(ctx), original);
    assert.deepEqual(snapshot(f, createdTask.id), before, 'Exact replay cannot restore a released assignment.');
    assert.deepEqual(f.store.getRequest(ctx.requestId), receipt);
    const withoutGeneration = { ...ctx };
    delete withoutGeneration.assignmentGeneration;
    const changedGeneration = { ...ctx, assignmentGeneration: released.assignmentGeneration };
    assert.notEqual(changedGeneration.assignmentGeneration, ctx.assignmentGeneration);
    for (const changed of [withoutGeneration, changedGeneration]) {
      assert.throws(() => invoke(changed), { code: 'REQUEST_ID_CONFLICT' });
      assert.deepEqual(snapshot(f, createdTask.id), before);
      assert.deepEqual(f.store.getRequest(ctx.requestId), receipt);
    }
  }
  const staleCtx = observedContext(f.actor, released, { assignmentGeneration: claimedTask.assignmentGeneration });
  assert.notEqual(staleCtx.assignmentGeneration, released.assignmentGeneration);
  assert.throws(() => f.store.claimTask(released.id, {}, staleCtx), { code: 'STALE_ASSIGNMENT' });
  assert.deepEqual(snapshot(f, createdTask.id), before);
  assert.equal(f.store.getRequest(staleCtx.requestId), null);
});

for (const state of ['running', 'unknown']) {
  test('release retains synthetic ' + state + ' run identity, blocker and resource custody', t => {
    const f = fixture(t);
    const task = f.claim(f.create({ resource: 'fixture:release-' + state }));
    const run = {
      runId: 'synthetic-domain-' + state, resourceId: task.resource,
      attemptId: 'synthetic-attempt', receiptRef: 'fixture:synthetic-domain-receipt',
    };
    const observation = {
      runId: run.runId, resourceId: task.resource, state, receiptRef: run.receiptRef,
      observedAt: new Date(f.now()).toISOString(),
      ...(state === 'running' ? { startedAt: new Date(f.now()).toISOString() } : {}),
    };
    const linkedStore = f.open({
      initialize: false,
      verifyInspection: ({ inspection }) => isDeepStrictEqual(inspection, observation),
    });
    // Deliberate synthetic domain fixture: no runner, OS process or real work is
    // claimed. Public waitTask links and records this fixture observation.
    const linked = f.committedTask(linkedStore.waitTask(task.id, {
      run, inspection: observation, nextAction: 'Reconcile this synthetic existing run.', release: false,
    }, observedContext(f.actor, task)));
    const released = f.committedTask(f.store.releaseTask(task.id, releaseInput(), releaseContext(f.actor, linked)));
    assert.deepEqual(released.run, linked.run);
    assert.deepEqual(released.runHistory, linked.runHistory);
    assert.deepEqual(released.lastConfirmed, linked.lastConfirmed);
    assert.equal(released.resource, linked.resource);
    assert.equal(released.blocker, linked.blocker);
    assert.equal(released.state, linked.state);
    assert.equal(released.assignment, null);
    assert.equal(released.assignmentGeneration, linked.assignmentGeneration + 1);
    const competitor = f.create({ resource: linked.resource });
    const ctx = observedContext(person('Other resource claimant'), competitor);
    const before = snapshot(f, task.id);
    assert.throws(() => f.store.claimTask(competitor.id, {}, ctx), { code: 'RESOURCE_BUSY' });
    assert.deepEqual(snapshot(f, task.id), before);
    assert.equal(f.store.getTask(competitor.id).assignment, null);
    assert.equal(f.store.getRequest(ctx.requestId), null);
  });
}

for (const fault of ['lease-expiry', 'post-write-failure']) {
  test('release rolls back its real task/resource/event/receipt writes on ' + fault, t => {
    const f = fixture(t), task = f.claim(f.create({ resource: 'fixture:release-atomic-' + fault }));
    const input = releaseInput(), ctx = releaseContext(f.actor, task);
    const before = snapshot(f, task.id);
    const expiresAt = Date.parse(task.assignment.expiresAt);
    const encodedRequest = encodeSqlString(ctx.requestId), encodedTask = encodeSqlString(task.id);
    const originalPrepare = DatabaseSync.prototype.prepare;
    const originalExec = DatabaseSync.prototype.exec;
    const phases = new WeakMap();
    const writerTrace = createWriterTrace();
    let domainDatabase = null;
    let receiptWrites = 0, writerBegins = 0, writerCommits = 0, writerRollbacks = 0;
    let failure, returned, writeObservation;
    const trace = [];
    // Same real-SQL phase observation technique as
    // sqlite-writer-manual-expiry.test.mjs. No clock-call counting or fake bridge.
    try {
      DatabaseSync.prototype.exec = function (sql) {
        const prior = phases.get(this);
        const result = originalExec.call(this, sql);
        writerTrace.record(this, sql);
        if (sql.startsWith('SAVEPOINT shift_writer_domain_')) trace.push('domain-start');
        if (sql.startsWith('ROLLBACK TO SAVEPOINT shift_writer_domain_')) trace.push('domain-rollback');
        if (sql === 'BEGIN' || sql === 'BEGIN IMMEDIATE') {
          phases.set(this, sql === 'BEGIN IMMEDIATE' ? 'write' : 'read');
          if (sql === 'BEGIN IMMEDIATE') { writerBegins++; trace.push('writer-begin'); }
        } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          phases.delete(this);
          if (prior === 'write') {
            if (sql === 'COMMIT') { writerCommits++; trace.push('writer-commit'); }
            else { writerRollbacks++; trace.push('writer-rollback'); }
          }
        }
        return result;
      };
      DatabaseSync.prototype.prepare = function (sql) {
        const statement = originalPrepare.call(this, sql);
        const database = this;
        if (sql === 'INSERT INTO receipts(request_id,digest,expires_ms,json) VALUES (?,?,?,?)') {
          return {
            run(...args) {
              const result = statement.run(...args);
              if (args[0] === encodedRequest) {
                receiptWrites++;
                domainDatabase = database;
                assert.equal(args.length, 4);
                assert.equal(phases.get(database), 'write');
                const receipt = originalPrepare.call(database,
                  'SELECT json FROM receipts WHERE request_id=?').get(encodedRequest);
                const current = originalPrepare.call(database, 'SELECT json FROM tasks WHERE id=?').get(encodedTask);
                assert.ok(receipt);
                assert.ok(current);
                writeObservation = { receipt: JSON.parse(receipt.json), task: JSON.parse(current.json) };
                assert.equal(writeObservation.receipt.operation, 'release');
                assert.equal(writeObservation.receipt.target.id, task.id);
                assert.equal(writeObservation.receipt.revision, writeObservation.task.revision);
                assert.equal(args[1], writeObservation.receipt.digest);
                assert.equal(args[2], Date.parse(writeObservation.receipt.expiresAt));
                assert.equal(args[3], receipt.json);
                assert.equal(writeObservation.task.assignment, null);
                assert.equal(writeObservation.task.assignmentGeneration, task.assignmentGeneration + 1);
                assert.equal(writeObservation.receipt.requestId, ctx.requestId);
                trace.push('real-release-receipt-written');
                if (fault === 'lease-expiry') {
                  f.advanceTo(expiresAt);
                  trace.push('utc-reached-exact-lease-expiry');
                } else {
                  trace.push('controlled-post-write-failure');
                  throw Object.assign(new Error('Controlled fixture failure after real release receipt INSERT.'),
                    { code: 'RELEASE_FIXTURE_WRITE_FAILURE' });
                }
              }
              return result;
            },
          };
        }
        return statement;
      };
      try { returned = f.store.releaseTask(task.id, input, ctx); }
      catch (error) { failure = error; }
    } finally {
      DatabaseSync.prototype.prepare = originalPrepare;
      DatabaseSync.prototype.exec = originalExec;
    }
    t.diagnostic(JSON.stringify({ fault, code: failure?.code, receiptWrites, writerBegins, writerCommits, writerRollbacks, trace }));
    assert.equal(receiptWrites, 1, 'The fault follows a real receipt INSERT, not an early planning refusal.');
    assert.ok(writeObservation);
    assert.equal(returned, undefined);
    assert.ok(failure instanceof Error);
    if (fault === 'lease-expiry') assert.equal(failure.code, 'ASSIGNMENT_EXPIRED');
    assert.equal(writerBegins, 2, 'Registration and domain acquisition remain separately observed.');
    assert.equal(writerCommits, 2, 'Registration and cancellation COMMITs do not commit the failed release.');
    assert.equal(writerRollbacks, 0, 'Domain cancellation retains the same writer through its savepoint rollback.');
    assert.ok(domainDatabase, 'The observed target receipt INSERT identifies the actual domain connection.');
    assert.deepEqual(phaseCounts(writerTrace.counts(domainDatabase)), {
      writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
      domainStarts: 1, domainRollbacks: 1, domainCommits: 0,
      admissionCommits: 1, cancellationCommits: 1,
    });
    assert.equal(domainDatabase.isTransaction, false, 'The failed domain and cancellation have released their writer.');
    assert.deepEqual(trace, [
      'writer-begin', 'writer-commit', 'writer-begin', 'domain-start',
      'real-release-receipt-written',
      fault === 'lease-expiry' ? 'utc-reached-exact-lease-expiry' : 'controlled-post-write-failure',
      'domain-rollback', 'writer-commit',
    ], 'The fault stays after real domain DML; only its rollback and coordination cancellation follow.');
    assert.deepEqual(snapshot(f, task.id), before);
    assert.equal(f.store.getRequest(ctx.requestId), null);
    const probe = new DatabaseSync(f.settings.dbPath);
    try {
      probe.exec('PRAGMA busy_timeout = 0');
      probe.exec('BEGIN IMMEDIATE');
      assert.equal(probe.prepare('SELECT count(*) AS count FROM receipts WHERE request_id=?').get(encodedRequest).count, 0);
      probe.exec('ROLLBACK');
    } finally { probe.close(); }
  });
}
