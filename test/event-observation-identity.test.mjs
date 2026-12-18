import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { inspectRun, inspectedResultValidator } from '../src/runner.mjs';

const DAY = 86400000, LEASE = 60000;
const projectId = 'original-observation-project', runId = 'original-run';
const AT = '2033-05-18T04:33:20.000+01:00', LATER = '2033-05-18T03:34:00.000Z';
const contextFor = (holder, task) => ({ actor: holder, requestId: randomUUID(),
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration });
const invoke = (store, operation, id, input, context) =>
  store[operation === 'wait' ? 'waitTask' : 'resumeTask'](id, input, context, { includeOutcome: true });
const facts = observation => ({ runId: observation.runId, state: observation.state,
  runnerState: observation.runnerState, receiptRef: observation.receiptRef, observedAt: observation.observedAt,
  ...(Object.hasOwn(observation, 'observationRef') ? { observationRef: observation.observationRef } : {}) });

function fixture(t, { receiptRef = 'receipts/original.json' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'shift-original-observation-'));
  const holder = { sessionUuid: randomUUID(), name: 'Original observation holder', role: null };
  const handles = new Set();
  let now = 2000000000000, trusted = null, verificationCalls = 0;
  const settings = { dbPath: join(root, 'coordination.sqlite'), projectId, leaseMs: LEASE,
    now: () => now, authorize: () => true,
    verifyInspection: value => { verificationCalls++; return inspectedResultValidator(trusted)(value); } };
  const open = extra => { const store = openStore({ ...settings, ...extra }); handles.add(store); return store; };
  const store = open({ initialize: true }), native = createSqliteClient({ ...settings, readOnly: true });
  handles.add(native);
  const id = 'observation-task';
  store.createTask({ id, title: 'Retain the original trusted operation facts.',
    resource: 'fixture-resource', acceptance: 'Replaying does not replace an original observation.' },
  { actor: holder, requestId: randomUUID() });
  store.claimTask(id, {}, contextFor(holder, store.getTask(id)));
  const launched = store.getTask(id), profile = { projectId, root, runner: { module: 'driver.mjs' } };
  writeFileSync(join(root, 'driver-calls.log'), '');
  writeFileSync(join(root, 'driver.mjs'), [
    "import fs from 'node:fs';", "import path from 'node:path';",
    'export function inspectRun({ projectRoot }) {',
    "  fs.appendFileSync(path.join(projectRoot, 'driver-calls.log'), 'inspect\\n');",
    "  return JSON.parse(fs.readFileSync(path.join(projectRoot, 'driver-receipt.json'), 'utf8'));",
    '}',
  ].join('\n'));
  const run = { runId, resourceId: 'fixture-resource', receiptRef };
  const raw = (state, receiptRef = run.receiptRef, observedAt = AT) => ({
    schemaVersion: 1, projectId, taskId: id, runId, attemptId: 'original-attempt', resourceId: run.resourceId,
    taskRevision: launched.revision, assignmentId: launched.assignment.id,
    initiatingSessionId: holder.sessionUuid, commandRef: 'commands/original.json',
    commandDigest: 'a'.repeat(64), shiftVersion: 'observation-fixture',
    state, createdAt: AT, startedAt: AT, finishedAt: ['succeeded', 'failed'].includes(state) ? AT : null,
    observedAt, receiptRef,
    instance: { runnerKind: 'fixture', runnerId: 'original-runner', processId: 1234, startFingerprint: 'original-instance' },
    outcome: state === 'succeeded' ? { exitCode: 0, signal: null, resultRef: 'results/original.json' }
      : state === 'failed' ? { exitCode: 9, signal: null } : null,
    observationRef: 'details:' + randomUUID(),
    arbitraryDiagnostic: { text: 'This raw driver field is not retained.' },
  });
  const observed = async (state, { capture = true, receiptRef = run.receiptRef, observedAt = AT } = {}) => {
    writeFileSync(join(root, 'driver-receipt.json'), JSON.stringify(raw(state, receiptRef, observedAt)));
    const current = store.getTask(id);
    trusted = await inspectRun(profile, current, { runId, receiptRef, retainObservation: capture });
    return trusted;
  };
  const link = () => store.waitTask(id, { run, nextAction: 'Observe the same operation.' },
    contextFor(holder, store.getTask(id)));
  const input = (operation, observation) => operation === 'wait'
    ? { run: { ...run, receiptRef: observation.receiptRef ?? run.receiptRef },
      inspection: observation, nextAction: 'Continue the same operation.', release: false }
    : { inspection: observation };
  t.after(() => {
    const failures = [];
    for (const handle of handles) { try { handle.close(); } catch (error) { failures.push(error); } }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Observation fixture cleanup failed.');
  });
  return { root, holder, store, native, id, run, settings, open, observed, link, input, raw,
    trust: value => { trusted = value; },
    checks: () => verificationCalls,
    driverCalls: () => readFileSync(join(root, 'driver-calls.log'), 'utf8').split('\n').filter(Boolean).length,
    snapshot: () => native.call('export'),
    advance: ms => { now += ms; },
    cleanupReceipts() {
      const client = createSqliteClient(settings); handles.add(client);
      assert.equal(client.call('cleanupReceipts', { maxBatches: 4 }).error, null);
    },
  };
}

for (const operation of ['wait', 'resume']) {
  for (const capture of [false, true]) {
    test(operation + ' retains original ' + (capture ? 'captured' : 'legacy') + ' observation through replay and receipt expiry', async t => {
      const f = fixture(t, { receiptRef: capture ? 'r'.repeat(2049) : 'receipts/original.json' });
      if (operation === 'resume') f.link();
      const observation = await f.observed(operation === 'wait' ? 'running' : 'succeeded',
        { capture, receiptRef: capture ? 'r'.repeat(2049) : f.run.receiptRef });
      const original = f.store.getTask(f.id), input = f.input(operation, observation);
      const context = contextFor(f.holder, original), first = invoke(f.store, operation, f.id, input, context);
      const event = f.store.events({ taskId: f.id }).items.find(row => row.details.requestId === context.requestId);
      assert.ok(event);
      assert.equal(event.action, operation);
      assert.deepEqual(event.details.observation, facts(observation));
      assert.equal(Object.hasOwn(event.details.observation, 'instance'), false);
      assert.equal(Object.hasOwn(event.details.observation, 'outcome'), false);
      assert.equal(Object.hasOwn(event.details.observation, 'arbitraryDiagnostic'), false);
      assert.equal(Object.hasOwn(event.details.observation, 'recordedAt'), false);
      assert.equal(Object.hasOwn(event.details.observation, 'observationRef'), capture);
      assert.equal(event.details.observation.observedAt, AT, 'Keep the verified original spelling, not a new time.');
      assert.equal(event.details.observation.receiptRef.length, capture ? 2049 : f.run.receiptRef.length);
      assert.equal(first.replayed, false);
      assert.equal(first.result.operation, operation);
      assert.equal(Object.hasOwn(first.result, 'task'), false);
      assert.equal(Object.hasOwn(first.result, 'observation'), false);
      assert.ok(Buffer.byteLength(JSON.stringify(first.result)) <= 2048);
      const canonical = canonicalJSON({ projectId, operation, targetId: f.id, actor: f.holder,
        expectedRevision: context.expectedRevision, assignmentId: context.assignmentId,
        assignmentGeneration: context.assignmentGeneration, input });
      assert.equal(first.result.digest, createHash('sha256').update(canonical).digest('hex'));
      const firstReceipt = f.store.getRequest(context.requestId);
      f.store.commentTask(f.id, { text: 'Later task state must not replace original run evidence.' },
        contextFor(f.holder, f.store.getTask(f.id)));
      const later = await f.observed('failed', { capture, receiptRef: observation.receiptRef, observedAt: LATER });
      f.store.resumeTask(f.id, { inspection: later }, contextFor(f.holder, f.store.getTask(f.id)));
      assert.equal(f.store.getTask(f.id).run.inspection.observedAt, LATER);
      writeFileSync(join(f.root, 'driver-receipt.json'), JSON.stringify({ ...f.raw('failed'), runId: 'unrelated-later-run' }));
      rmSync(join(f.root, '.nomera-shift', 'details'), { recursive: true, force: true });
      f.advance(LEASE + 1);
      const authority = f.snapshot(), calls = f.driverCalls(), checks = f.checks();
      f.store.close();
      const reopened = f.open({ initialize: false,
        authorize: () => { throw new Error('Replay used current authorization.'); },
        verifyInspection: () => { throw new Error('Replay verified a new observation.'); } });
      assert.deepEqual(invoke(reopened, operation, f.id, input, context), { result: first.result, replayed: true });
      assert.deepEqual(reopened.getRequest(context.requestId), firstReceipt);
      assert.throws(() => invoke(reopened, operation, f.id,
        { ...input, inspection: { ...observation, observedAt: LATER } }, context),
      { code: 'REQUEST_ID_CONFLICT' });
      assert.deepEqual(f.snapshot(), authority);
      assert.equal(f.driverCalls(), calls);
      assert.equal(f.checks(), checks);
      assert.deepEqual(reopened.events({ taskId: f.id }).items.find(row => row.details.requestId === context.requestId), event);
      f.advance(DAY + 1); f.cleanupReceipts();
      const evidence = reopened.getRequestEvidence(context.requestId), afterCleanup = f.snapshot();
      assert.equal(evidence.receipt, null);
      assert.equal(evidence.journalChecked, true);
      assert.equal(evidence.committed.source, 'event');
      assert.equal(evidence.committed.eventSeq, first.result.eventSeq);
      assert.equal(evidence.committed.digest, first.result.digest);
      assert.throws(() => invoke(reopened, operation, f.id, input, context), { code: 'ALREADY_COMMITTED' });
      assert.deepEqual(reopened.events({ taskId: f.id }).items.find(row => row.details.requestId === context.requestId), event);
      assert.deepEqual(f.snapshot(), afterCleanup);
      assert.equal(f.driverCalls(), calls);
    });
  }

  for (const refusal of ['untrusted', 'different-run']) {
    test(operation + ' refuses ' + refusal + ' inspection without an observation event or authority effects', async t => {
      const f = fixture(t);
      if (operation === 'resume') f.link();
      const observation = await f.observed('running');
      const altered = refusal === 'untrusted' ? { ...observation, receiptRef: 'forged-receipt' }
        : { ...observation, runId: 'different-run' };
      const context = contextFor(f.holder, f.store.getTask(f.id)), before = f.snapshot();
      assert.throws(() => invoke(f.store, operation, f.id, f.input(operation, altered), context),
        { code: refusal === 'untrusted' ? 'INSPECTION_UNVERIFIED' : 'RUN_MISMATCH' });
      assert.equal(f.store.getRequest(context.requestId), null);
      assert.deepEqual(f.snapshot(), before);
    });
  }
}

for (const prior of [false, true]) {
  test('wait without a fresh inspection omits observation evidence ' + (prior ? 'despite a prior task observation' : 'on first link'), async t => {
    const f = fixture(t);
    if (prior) {
      const observation = await f.observed('running');
      invoke(f.store, 'wait', f.id, f.input('wait', observation), contextFor(f.holder, f.store.getTask(f.id)));
    }
    const context = contextFor(f.holder, f.store.getTask(f.id)), beforeChecks = f.checks();
    const result = f.store.waitTask(f.id, { run: f.run, nextAction: 'No new inspection was supplied.' }, context);
    const event = f.store.events({ taskId: f.id }).items.find(row => row.seq === result.eventSeq);
    assert.equal(Object.hasOwn(event.details, 'observation'), false);
    assert.equal(f.checks(), beforeChecks);
    assert.equal(f.store.getTask(f.id).run.inspection === null, !prior);
  });
}

test('a minimal trusted legacy inspection retains only its actual scalar facts', t => {
  const f = fixture(t), observation = { runId, state: 'running', resourceId: f.run.resourceId };
  f.trust(observation);
  const context = contextFor(f.holder, f.store.getTask(f.id));
  const result = f.store.waitTask(f.id, f.input('wait', observation), context);
  const event = f.store.events({ taskId: f.id }).items.find(row => row.seq === result.eventSeq);
  assert.deepEqual(event.details.observation, { runId, state: 'running' });
  assert.equal(Object.hasOwn(event.details.observation, 'receiptRef'), false, 'Do not borrow the linked receipt.');
  assert.equal(Object.hasOwn(event.details.observation, 'observedAt'), false, 'Do not invent an observation time.');
});

test('supported import and replay preserve a historical event without observation metadata', async t => {
  const f = fixture(t), observation = await f.observed('running', { capture: false });
  const context = contextFor(f.holder, f.store.getTask(f.id)), input = f.input('wait', observation);
  const first = invoke(f.store, 'wait', f.id, input, context), data = f.snapshot();
  const event = data.events.find(row => row.details.requestId === context.requestId);
  delete event.details.observation;
  const destination = join(f.root, 'historical.sqlite'), importer = createSqliteClient({ ...f.settings, dbPath: destination });
  importer.call('init');
  assert.equal(importer.call('import', { data }).imported, true);
  importer.close();
  const historical = f.open({ dbPath: destination, initialize: false,
    authorize: () => { throw new Error('Historical replay used current authority.'); },
    verifyInspection: () => { throw new Error('Historical replay inspected again.'); } });
  assert.deepEqual(invoke(historical, 'wait', f.id, input, context), { result: first.result, replayed: true });
  const retained = historical.events({ taskId: f.id }).items.find(row => row.details.requestId === context.requestId);
  assert.equal(Object.hasOwn(retained.details, 'observation'), false);
  assert.deepEqual(retained, event);
});
