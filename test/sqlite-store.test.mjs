import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { createWriterTrace, phaseCounts } from './support/sqlite-writer-trace.mjs';
import { importStore } from '../src/sqlite-import.mjs';

const PROJECT = 'sqlite-store-fixture';
const ACTOR = { sessionUuid: 'c2f856ef-017a-4cd4-a603-d6b2c3a3b937', name: 'SQLite fixture', role: null };
const clone = value => structuredClone(value);
const code = expected => error => error?.code === expected;
function fail(code, message, details = {}) {
  throw Object.assign(new Error(message), { code, details });
}

function fixture(t, { initialize = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-sqlite-store-'));
  const options = { dbPath: join(directory, 'coordination.sqlite'), projectId: PROJECT };
  const clients = [];
  const open = more => {
    const client = createSqliteClient({ ...options, error: fail, ...more });
    clients.push(client);
    return client;
  };
  t.after(() => {
    const failures = [];
    for (const client of clients) {
      try { client.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Fixture clients did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const client = open();
  if (initialize) client.call('init');
  return { directory, options, client, open };
}

// This is a trusted planner fixture using the retained Store command shape.
// It does not implement policy or mutate a database outside the client API.
function command(snapshot, { id = 'task-one', requestId = randomUUID(), patch = {}, operation } = {}) {
  const previous = snapshot.tasks.find(entry => entry.task.id === id);
  const old = previous?.task ?? null;
  const at = new Date().toISOString();
  const task = {
    id, projectId: PROJECT, revision: 1, state: 'open', priority: 2,
    title: 'Retained \u03a9 task', acceptance: { criterion: 'Preserve exact fixture history.', requiresAuthorAcceptance: false },
    source: 'fixture://original', role: null, resource: null, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [], run: null, runHistory: [],
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    blocker: null, nextAction: '', createdAt: at, updatedAt: at,
    ...(old ? structuredClone(old) : {}), ...structuredClone(patch),
    revision: old ? old.revision + 1 : 1, updatedAt: at,
  };
  operation ??= old ? 'comment' : 'create';
  const request = {
    projectId: PROJECT, operation, targetId: old ? id : null, actor: ACTOR,
    expectedRevision: old?.revision ?? null, assignmentId: old?.assignment?.id ?? null,
    input: { id, title: task.title, nextAction: task.nextAction },
  };
  const requestCanonical = canonicalJSON(request);
  const digest = createHash('sha256').update(requestCanonical).digest('hex');
  const eventSeq = snapshot.ledger.seq + 1;
  const result = { task, eventSeq, requestId };
  return {
    expectedLedger: structuredClone(snapshot.ledger),
    target: { id, expectedNativeRevision: previous?.nativeRevision ?? null, task },
    readGuards: [], resourceChanges: [],
    event: {
      seq: eventSeq, id: randomUUID(), projectId: PROJECT, taskId: id, action: operation,
      at, actor: ACTOR, beforeRevision: old?.revision ?? 0, afterRevision: task.revision,
      details: {
        requestId, stateBefore: old?.state ?? null, stateAfter: task.state,
        assignmentBefore: old?.assignment?.id ?? null, assignmentAfter: task.assignment?.id ?? null,
      },
    },
    receipt: { requestId, digest, operation, at, requestCanonical, result },
  };
}

function seed(client) {
  const first = command(client.call('snapshot'), { requestId: 'original-create' });
  const committed = client.call('commit', first).result;
  const claimedAt = new Date(Date.now() - 1000).toISOString();
  const expiresAt = new Date(Date.now() + 60000).toISOString();
  const second = command(client.call('snapshot'), {
    requestId: 'retained-assignment', operation: 'claim',
    patch: {
      state: 'in_progress', resource: 'fixture-resource', assignmentGeneration: 7,
      assignment: { id: 'assignment-seven', generation: 7, holder: ACTOR, renewalNumber: 0, claimedAt, expiresAt },
      comments: [{ id: 'comment-one', kind: 'note', text: 'Exact text \u03a9\nwith whitespace. ', actor: ACTOR }],
      runHistory: [{ runId: 'historical-run', state: 'completed', receiptRef: 'fixture://old-run' }],
      nextAction: 'Continue the original assignment.',
    },
  });
  second.resourceChanges = [{
    resourceId: 'fixture-resource', expectedNativeRevision: null,
    record: { resourceId: 'fixture-resource', taskId: 'task-one', assignmentId: 'assignment-seven',
      expiresAt, runId: null, runState: null },
  }];
  client.call('commit', second);
  return { first, second, committed };
}

// Portable v1 stored complete original requests and results, not v3 short receipts.
// Use the original fixture inputs and captured results; never infer a historical
// task from a later snapshot. Verify every intent against its committed digest.
function portableV1(document, originals) {
  const data = clone(document);
  data.format = 'shift.sqlite-export.v1';
  delete data.rolePolicy;
  delete data.requestEvents;
  data.receipts = originals.map(receipt => {
    const short = document.receipts.find(r => r.requestId === receipt.requestId);
    assert.equal(short.digest, createHash('sha256').update(receipt.requestCanonical).digest('hex'));
    assert.equal(short.revision, receipt.result.task.revision);
    assert.equal(short.eventSeq, receipt.result.eventSeq);
    return { ...receipt, request: JSON.parse(receipt.requestCanonical) };
  });
  return data;
}

test('SQLite existing readers never create a missing authority or its parents', t => {
  const f = fixture(t, { initialize: false });
  const dbPath = join(f.directory, 'missing-parent', 'state.sqlite');
  const reader = f.open({ dbPath, readOnly: true });
  assert.throws(() => reader.call('snapshot'), code('NOT_INITIALIZED'));
  assert.throws(() => reader.call('getRequest', { requestId: 'missing' }), code('NOT_INITIALIZED'));
  assert.equal(existsSync(dbPath), false);
  assert.equal(existsSync(join(f.directory, 'missing-parent')), false);
  assert.deepEqual(readdirSync(f.directory), []);
});

test('SQLite explicit initialization is idempotent, project-bound and read-only fenced', t => {
  const f = fixture(t, { initialize: false });
  assert.deepEqual(f.client.call('init'), { projectId: PROJECT, initialized: true });
  assert.deepEqual(f.client.call('init'), { projectId: PROJECT, initialized: false });
  const before = f.client.call('snapshot');
  assert.deepEqual(before.tasks, []);
  assert.equal(before.ledger.seq, 0);
  const foreign = f.open({ projectId: 'another-project' });
  assert.throws(() => foreign.call('snapshot'), code('PROJECT_MISMATCH'));
  const reader = f.open({ readOnly: true });
  assert.deepEqual(reader.call('snapshot'), before);
  assert.throws(() => reader.call('commit', command(before)), code('READ_ONLY'));
  assert.deepEqual(f.client.call('snapshot'), before);
});

test('SQLite durable receipt replay returns the old result and changed intent never writes', t => {
  const f = fixture(t);
  const { first, second, committed } = seed(f.client);
  const current = f.client.call('snapshot');
  f.client.close();
  const reopened = f.open();
  const saved = reopened.call('getRequest', { requestId: first.receipt.requestId }).receipt;
  assert.deepEqual(saved.result, committed);
  assert.equal(Object.hasOwn(saved.result, 'task'), false);
  assert.equal(saved.result.revision, 1);
  assert.equal(saved.result.result.state, 'open');
  assert.equal(saved.digest, first.receipt.digest);
  const replay = reopened.call('commit', first);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, saved.result);
  assert.deepEqual(replay.receipt, saved);
  assert.deepEqual(reopened.call('snapshot'), current);
  assert.equal(reopened.call('getRequest', { requestId: second.receipt.requestId }).receipt.result.revision, 2);
  const changed = clone(first);
  const changedRequest = JSON.parse(changed.receipt.requestCanonical);
  changedRequest.input.title = 'Different original intent';
  changed.receipt.requestCanonical = canonicalJSON(changedRequest);
  changed.receipt.digest = createHash('sha256').update(changed.receipt.requestCanonical).digest('hex');
  assert.throws(() => reopened.call('commit', changed), code('REQUEST_ID_CONFLICT'));
  assert.deepEqual(reopened.call('snapshot'), current);
  assert.equal(reopened.call('events').events.length, 2);
});

test('SQLite outer transaction rolls back task, resource, event and receipt together', t => {
  const f = fixture(t);
  const before = f.client.call('snapshot');
  const input = command(before, { requestId: 'rolled-back-request', patch: { resource: 'rollback-resource' } });
  input.resourceChanges = [{
    resourceId: 'rollback-resource', expectedNativeRevision: null,
    record: { resourceId: 'rollback-resource', taskId: null, assignmentId: null,
      expiresAt: null, runId: null, runState: null },
  }];
  const sentinel = new Error('Fixture failure after the nested commit writes.');
  let callbacks = 0;
  assert.throws(() => f.client.transaction(() => {
    callbacks++;
    const staged = f.client.call('commit', input);
    assert.equal(staged.result.requestId, input.receipt.requestId);
    throw sentinel;
  }), error => error === sentinel);
  assert.equal(callbacks, 1, 'Transaction callbacks must not be retried.');
  assert.deepEqual(f.client.call('snapshot'), before);
  assert.deepEqual(f.client.call('events').events, []);
  assert.equal(f.client.call('getRequest', { requestId: input.receipt.requestId }).receipt, null);
  assert.equal(f.client.call('commit', input).replayed, false, 'A rolled-back request was never committed.');
});

test('SQLite commit-time lease, read and resource fences refuse without partial publication', t => {
  const f = fixture(t);
  seed(f.client);
  const before = f.client.call('snapshot');
  const cases = [
    ['expired', 'ASSIGNMENT_EXPIRED', input => { input.validUntilMs = Date.now() - 1; }],
    ['task-read', 'CAS_CONFLICT', input => {
      input.readGuards = [{ id: 'task-one', nativeRevision: '-999' }];
    }],
    ['resource', 'CAS_CONFLICT', input => {
      input.resourceChanges = [{
        resourceId: 'fixture-resource', expectedNativeRevision: null,
        record: clone(before.resources[0].record),
      }];
    }],
  ];
  for (const [name, expected, alter] of cases) {
    const input = command(before, { requestId: 'refused-' + name, patch: { nextAction: name } });
    alter(input);
    assert.throws(() => f.client.call('commit', input), code(expected), name);
    assert.deepEqual(f.client.call('snapshot'), before, name);
    assert.equal(f.client.call('getRequest', { requestId: input.receipt.requestId }).receipt, null, name);
    assert.equal(f.client.call('events').events.length, 2, name);
  }
});


test('SQLite outer transaction rechecks the original lease after its callback returns', t => {
  const f = fixture(t);
  const before = f.client.call('snapshot');
  const input = command(before, { requestId: 'expires-before-outer-commit' });
  input.validUntilMs = Date.now() + 250;
  let staged = false, callbacks = 0;
  assert.throws(() => f.client.transaction(() => {
    callbacks++;
    f.client.call('commit', input);
    staged = true;
    const waitMs = Math.max(0, input.validUntilMs - Date.now()) + 10;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  }), code('ASSIGNMENT_EXPIRED'));
  assert.equal(staged, true, 'The nested write must precede the observed expiry.');
  assert.equal(callbacks, 1);
  assert.deepEqual(f.client.call('snapshot'), before);
  assert.deepEqual(f.client.call('events').events, []);
  assert.equal(f.client.call('getRequest', { requestId: input.receipt.requestId }).receipt, null);
});

// Each Worker owns a real independent SQLite connection. They announce readiness
// before a shared start message; the parent joins every original Worker exit.
async function runConcurrent(options, jobs) {
  const source = [
    "const {parentPort,workerData}=require('node:worker_threads');",
    "const {createHash,randomUUID}=require('node:crypto');",
    '(async () => {',
    " const {createSqliteClient}=await import(workerData.clientModule);",
    " const {canonicalJSON}=await import(workerData.storeModule);",
    ' const PROJECT=workerData.options.projectId, ACTOR=workerData.actor;',
    ' const command=' + command.toString() + ';',
    ' let client;',
    ' try {',
    "  client=createSqliteClient({...workerData.options,error(code,message,details){throw Object.assign(new Error(message),{code,details});}});",
    "  client.call('snapshot');",
    "  parentPort.postMessage({stage:'ready'});",
    "  const start=await new Promise(resolve=>parentPort.once('message',resolve));",
    '  if (start.abort) return;',
    '  const job=workerData.job;',
    '  let callbacks=0;',
    '  const result=job.fresh ? client.transaction(()=>{callbacks++;return client.call("commit",command(client.call("snapshot"),job.options));}) : client.call("commit",job.input);',
    "  parentPort.postMessage({stage:'result',ok:true,result,callbacks});",
    " } catch(error) { parentPort.postMessage({stage:'result',ok:false,code:error.code,message:error.message}); }",
    " finally { try { client?.close(); } catch(error) { parentPort.postMessage({stage:'close-error',message:error.message}); } parentPort.close(); }",
    '})().catch(error=>{parentPort.postMessage({stage:"startup-error",message:error.message});parentPort.close();});',
  ].join('\n');
  const slots = [];
  let constructionError = null;
  for (const job of jobs) {
    const slot = { messages: [], ready: false, error: null, exitCode: null };
    let ready, exited;
    slot.readyPromise = new Promise(resolve => { ready = resolve; });
    slot.exitPromise = new Promise(resolve => { exited = resolve; });
    try { slot.worker = new Worker(source, {
      eval: true,
      workerData: { options, job, actor: ACTOR,
        clientModule: new URL('../src/sqlite-client.mjs', import.meta.url).href,
        storeModule: new URL('../src/store.mjs', import.meta.url).href },
    }); } catch (error) { constructionError = error; break; }
    slot.worker.on('message', message => {
      slot.messages.push(message);
      if (message.stage === 'ready') { slot.ready = true; ready(true); }
      else if (!slot.ready) ready(false);
    });
    slot.worker.on('error', error => { slot.error = error; ready(false); });
    slot.worker.on('exit', status => { slot.exitCode = status; ready(false); exited(); });
    slots.push(slot);
  }
  const ready = await Promise.all(slots.map(slot => slot.readyPromise));
  for (const slot of slots) if (slot.ready) {
    try { slot.worker.postMessage({ abort: constructionError !== null || ready.some(value => !value) }); }
    catch (error) { slot.error = error; }
  }
  await Promise.all(slots.map(slot => slot.exitPromise));
  if (constructionError) throw constructionError;
  for (const slot of slots) {
    assert.equal(slot.exitCode, 0);
    assert.equal(slot.error, null);
    assert.equal(slot.messages.some(message => ['startup-error', 'close-error'].includes(message.stage)), false);
  }
  assert.ok(ready.every(Boolean), JSON.stringify(slots.map(slot => slot.messages)));
  return slots.map(slot => {
    const results = slot.messages.filter(message => message.stage === 'result');
    assert.equal(results.length, 1);
    return results[0];
  });
}

test('SQLite concurrent stale commits have one winner and one durable event/receipt', async t => {
  const f = fixture(t);
  const before = f.client.call('snapshot');
  const inputs = ['left', 'right'].map(name => command(before, {
    requestId: 'race-' + name, patch: { title: name },
  }));
  const outcomes = await runConcurrent(f.options, inputs.map(input => ({ input })));
  assert.equal(outcomes.filter(result => result.ok).length, 1, JSON.stringify(outcomes));
  assert.equal(outcomes.find(result => !result.ok).code, 'CAS_CONFLICT');
  const winner = outcomes.find(result => result.ok).result;
  const winningInput = inputs.find(input => input.receipt.requestId === winner.result.requestId);
  assert.equal(winningInput.receipt.digest, winner.result.digest);
  assert.deepEqual(f.client.call('snapshot').tasks[0].task, winningInput.target.task);
  assert.equal(f.client.call('events').events.length, 1);
  assert.equal(inputs.filter(input => f.client.call('getRequest', { requestId: input.receipt.requestId }).receipt !== null).length, 1);
});

test('SQLite transaction planning serializes two clients without rerunning either callback', async t => {
  const f = fixture(t);
  f.client.call('commit', command(f.client.call('snapshot')));
  const outcomes = await runConcurrent(f.options, ['left', 'right'].map(name => ({
    fresh: true, options: { requestId: 'fresh-' + name, patch: { nextAction: name } },
  })));
  assert.ok(outcomes.every(result => result.ok), JSON.stringify(outcomes));
  assert.ok(outcomes.every(result => result.callbacks === 1), 'Each transaction plans exactly once.');
  assert.deepEqual(outcomes.map(result => result.result.result.revision).sort(), [2, 3]);
  assert.equal(f.client.call('snapshot').tasks[0].task.revision, 3);
  assert.deepEqual(f.client.call('events').events.map(event => event.seq), [1, 2, 3]);
});

test('SQLite preserved-data import retains identities, assignment/history and immutable receipt replay once', t => {
  const source = fixture(t), target = fixture(t);
  const { first, second, committed } = seed(source.client);
  let finalReceipt;
  // Exercise the real policy action alias: finish records technical_acceptance
  // while its durable request operation remains finish.
  const policy = openStore({ ...source.options, initialize: false,
    authorize: () => true, verifyEvidence: () => true });
  try {
    const task = policy.getTask('task-one');
    const input = { verification: { ref: 'fixture://preserved-completion' } };
    const guards = { expectedRevision: task.revision, assignmentId: task.assignment.id,
      assignmentGeneration: task.assignmentGeneration };
    const done = policy.finishTask(task.id, input, { actor: ACTOR, requestId: 'retained-finish', ...guards });
    const { requestId, digest, operation, at, eventSeq } = done;
    const requestCanonical = canonicalJSON({ projectId: PROJECT, operation, targetId: task.id,
      actor: ACTOR, ...guards, input });
    finalReceipt = { requestId, digest, operation, at, requestCanonical,
      result: { task: policy.getTask(task.id), eventSeq, requestId } };
  } finally { policy.close(); }
  const document = source.client.call('export');
  assert.equal(document.events.at(-1).action, 'technical_acceptance');
  assert.equal(document.receipts.at(-1).operation, 'finish');
  const original = clone(document);
  assert.equal(document.format, 'shift.sqlite-export.v5');
  assert.deepEqual(document.rolePolicy, { projectId: PROJECT, header: null, roles: [] });
  const exported = portableV1(document, [first.receipt, second.receipt, finalReceipt]);
  assert.deepEqual(importStore({ ...target.options, data: exported }), { projectId: PROJECT, imported: true });
  assert.deepEqual(target.client.call('export'), original);
  const imported = target.client.call('snapshot').tasks[0].task;
  assert.equal(imported.assignment.id, 'assignment-seven');
  assert.equal(imported.assignmentGeneration, 7);
  assert.deepEqual(imported.comments, original.tasks[0].task.comments);
  assert.deepEqual(imported.runHistory, original.tasks[0].task.runHistory);
  assert.deepEqual(importStore({ ...target.options, data: clone(exported) }), { projectId: PROJECT, imported: false });
  const replay = target.client.call('commit', first);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, committed);
  assert.equal(target.client.call('snapshot').tasks[0].task.revision, 3);
  assert.deepEqual(target.client.call('export'), original);
  const changed = clone(exported);
  changed.tasks[0].task.nextAction = 'Changed import content';
  assert.throws(() => importStore({ ...target.options, data: changed }), code('IMPORT_CONFLICT'));
  assert.deepEqual(target.client.call('export'), original);
  assert.deepEqual(source.client.call('export'), original);
});

test('SQLite import refuses a nonempty target without replacing its prior records', t => {
  const source = fixture(t), target = fixture(t);
  seed(source.client);
  target.client.call('commit', command(target.client.call('snapshot'), { id: 'unrelated-task' }));
  const before = target.client.call('export');
  assert.throws(() => importStore({ ...target.options, data: source.client.call('export') }), code('STORE_NOT_EMPTY'));
  assert.deepEqual(target.client.call('export'), before);
});

test('SQLite invalid import leaves an empty initialized target and no partial receipts', t => {
  const source = fixture(t), target = fixture(t);
  seed(source.client);
  const invalid = source.client.call('export');
  invalid.receipts[1].digest = '0'.repeat(64);
  const before = target.client.call('export');
  assert.throws(() => importStore({ ...target.options, data: invalid }));
  assert.deepEqual(target.client.call('export'), before);
});

test('legacy import rejects incomplete event/receipt history before creating the target', t => {
  const source = fixture(t);
  const { first, second } = seed(source.client);
  const complete = portableV1(source.client.call('export'), [first.receipt, second.receipt]);
  for (const missing of ['receipt', 'event']) {
    const target = fixture(t, { initialize: false });
    const data = clone(complete);
    if (missing === 'receipt') data.receipts.pop();
    else data.events.pop();
    assert.throws(() => importStore({ ...target.options, data }), code('LEGACY_EXPORT_INCOMPLETE'));
    assert.equal(existsSync(target.options.dbPath), false, missing);
    assert.deepEqual(readdirSync(target.directory), [], missing + ' must leave no database or sidecars');
  }
});

for (const operation of ['create', 'claim']) {
  test('SQLite replays a concurrent identical ' + operation + ' between receipt lookup and snapshot', t => {
    for (const window of ['initial-lookup', 'pre-writer']) {
      const f = fixture(t);
      let primaryProofs = 0, peerProofs = 0, unrelatedProofs = 0;
      let primary;
      const peer = openStore({ ...f.options, initialize: false,
        authorize({ input }) {
          if (input?.id === 'unrelated-race-task') unrelatedProofs++;
          else peerProofs++;
          return true;
        } });
      const originalExec = DatabaseSync.prototype.exec;
      const originalPrepare = DatabaseSync.prototype.prepare;
      const restore = () => {
        DatabaseSync.prototype.exec = originalExec;
        DatabaseSync.prototype.prepare = originalPrepare;
      };
      try {
        const input = operation === 'create'
          ? { id: 'same-request-task', title: 'Identical two-connection intent',
            acceptance: 'Retain exactly one event and the original request receipt.' }
          : {};
        let task = null;
        if (operation === 'claim') {
          const setup = peer.createTask({
            id: 'same-request-task', title: 'Existing task for identical claim',
            acceptance: 'Keep the original claim result after a concurrent same-ID commit.',
          }, { actor: ACTOR, requestId: 'same-request-setup' });
          task = peer.getTask(setup.target.id);
          assert.equal(task.revision, setup.revision);
        }
        const requestId = 'same-request-' + operation;
        const context = { actor: ACTOR, requestId,
          ...(task ? { expectedRevision: task.revision, assignmentId: null, assignmentGeneration: task.assignmentGeneration } : {}) };
        const invoke = store => operation === 'create'
          ? store.createTask(input, context)
          : store.claimTask(task.id, input, context);
        const before = f.client.call('export');
        let initialMisses = 0, injections = 0, unrelatedWrites = 0;
        let primaryWrites = 0, primaryRollbacks = 0;
        let primaryDatabase = null, peerDatabase = null, inPeer = false, peerResult, peerTask;
        const transactions = new WeakMap();
        const writerTrace = createWriterTrace();
        const commitIdenticalPeer = () => {
          injections++;
          assert.equal(injections, 1);
          inPeer = true;
          try {
            peerResult = invoke(peer);
            peerTask = peer.getTask(peerResult.target.id);
            assert.equal(peerTask.revision, peerResult.revision);
          } finally { inPeer = false; }
        };

        DatabaseSync.prototype.prepare = function (sql) {
          const statement = originalPrepare.call(this, sql);
          const database = this;
          if (sql === 'SELECT value FROM meta WHERE key=?') return {
            get(key) {
              const row = statement.get(key);
              // A cached statement must observe the transaction active for this call.
              const facts = transactions.get(database);
              if (key === 'ledger' && facts) facts.snapshot = true;
              return row;
            },
          };
          if (sql !== 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?') return statement;
          return {
            get(id) {
              const row = statement.get(id);
              const facts = transactions.get(database);
              if (id === encodeSqlString(requestId) && !inPeer) {
                if (primaryDatabase === null) {
                  assert.equal(row, undefined, 'The original primary receipt observation must actually be empty.');
                  initialMisses++;
                  primaryDatabase = database;
                }
                if (database === primaryDatabase && facts) facts.requestMissing = row === undefined;
              } else if (id === encodeSqlString(requestId) && inPeer) peerDatabase = database;
              return row;
            },
          };
        };
        // Observe metadata compilation at open, then trace only the planned operation.
        primary = openStore({ ...f.options, initialize: false,
          authorize() { primaryProofs++; return true; } });
        primaryProofs = 0;
        peerProofs = 0;
        unrelatedProofs = 0;

        DatabaseSync.prototype.exec = function (sql) {
          const facts = transactions.get(this);
          if (this === primaryDatabase && sql === 'BEGIN IMMEDIATE') {
            if (window === 'pre-writer' && injections === 0) {
              // The planning read has ended but no writer is held yet. A peer
              // can still commit the identical intent before writer admission.
              commitIdenticalPeer();
            }
            primaryWrites++;
          }
          const result = originalExec.call(this, sql);
          writerTrace.record(this, sql);
          if (sql === 'BEGIN' || sql === 'BEGIN IMMEDIATE') {
            transactions.set(this, { write: sql === 'BEGIN IMMEDIATE', snapshot: false, requestMissing: false });
          } else if (sql === 'COMMIT' || sql === 'ROLLBACK') transactions.delete(this);
          if (this !== primaryDatabase) return result;
          if (sql === 'ROLLBACK' && facts?.write) primaryRollbacks++;
          if (sql !== 'COMMIT' || !facts || facts.write) return result;
          if (window === 'initial-lookup' && facts.requestMissing && !facts.snapshot && injections === 0) {
            // The primary empty read has really committed and released its lock.
            commitIdenticalPeer();
          } else if (window === 'pre-writer') {
            if (facts.snapshot && unrelatedWrites === 0 && primaryWrites === 0) {
              // Invalidate only the ledger after the initial planning snapshot.
              // The later writer must honor a receipt committed after this plan.
              unrelatedWrites++;
              inPeer = true;
              try {
                peer.createTask({
                  id: 'unrelated-race-task', title: 'Invalidate only the shared ledger',
                  acceptance: 'Leave the original target and request untouched.',
                }, { actor: ACTOR, requestId: 'unrelated-race-request' });
              } finally { inPeer = false; }
            }
          }
          return result;
        };
        const primaryResult = invoke(primary);
        restore();

        const afterPlanning = window === 'pre-writer';
        assert.equal(initialMisses, 1, window);
        assert.equal(injections, 1, window);
        assert.equal(unrelatedWrites, afterPlanning ? 1 : 0, window);
        assert.ok(primaryDatabase && peerDatabase, window);
        assert.notEqual(primaryDatabase, peerDatabase, 'The interleaving must use two real SQLite connections.');
        assert.deepEqual(primaryResult, peerResult, window);
        assert.equal(primaryProofs, afterPlanning ? 1 : 0, 'Snapshot replay must not repeat primary policy hooks: ' + window);
        assert.equal(peerProofs, 1, window);
        assert.equal(unrelatedProofs, afterPlanning ? 1 : 0, window);
        assert.equal(primaryWrites, afterPlanning ? 2 : 0, 'Pre-writer replay exposes registration and domain acquisition; initial replay starts neither: ' + window);
        assert.equal(primaryRollbacks, 0, 'Receipt replay must not require a rejected writer transaction: ' + window);
        assert.deepEqual(phaseCounts(writerTrace.counts(primaryDatabase)), afterPlanning ? {
          writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
          domainStarts: 1, domainRollbacks: 0, domainCommits: 1,
          admissionCommits: 1, cancellationCommits: 0,
        } : writerTrace.emptyCounts(),
        'A late receipt is returned from the one domain transaction; an early receipt starts zero writers.');
        const peerMutations = 1 + unrelatedWrites;
        assert.deepEqual(phaseCounts(writerTrace.counts(peerDatabase)), {
          writerBegins: 2 * peerMutations, writeRollbacks: 0, writeCommits: 2 * peerMutations,
          domainStarts: peerMutations, domainRollbacks: 0, domainCommits: peerMutations,
          admissionCommits: peerMutations, cancellationCommits: 0,
        }, 'Both peer registration and domain phases account for exactly the genuine peer effects.');
        const after = f.client.call('export');
        assert.equal(after.events.length, before.events.length + 1 + unrelatedWrites, window);
        assert.equal(after.receipts.length, before.receipts.length + 1 + unrelatedWrites, window);
        assert.equal(after.events.filter(event => event.details.requestId === requestId).length, 1, window);
        const receipts = after.receipts.filter(receipt => receipt.requestId === requestId);
        assert.equal(receipts.length, 1, window);
        assert.deepEqual(receipts[0], primaryResult, window);
        assert.equal(Object.hasOwn(primaryResult, 'task'), false);
        assert.equal(after.requestEvents.filter(event => event.requestId === requestId).length, 1, window);
        assert.deepEqual(primary.getRequest(requestId).result, peerResult, window);
        assert.deepEqual(primary.getTask('same-request-task'), peerTask, window);
        t.diagnostic(window + ': one identical peer commit; primary write attempts=' + primaryWrites
          + ', actual rollbacks=' + primaryRollbacks + ', primary policy calls=' + primaryProofs);
      } finally {
        restore();
        try { primary?.close(); } finally { peer.close(); }
      }
    }
  });
}

test('SQLite mutation planning preserves existing IDs and refuses unsupported projections before policy', t => {
  const f = fixture(t);
  seed(f.client);
  const before = f.client.call('export');
  let policyCalls = 0;
  const store = openStore({ ...f.options, initialize: false,
    authorize() { policyCalls++; return true; } });
  const database = new DatabaseSync(f.options.dbPath);
  try {
    assert.throws(() => store.createTask({
      id: 'task-one', title: 'Existing explicit ID', acceptance: 'Preserve the original task.',
    }, { actor: ACTOR, requestId: 'duplicate-explicit-id' }), code('TASK_EXISTS'));
    assert.equal(f.client.call('getRequest', { requestId: 'duplicate-explicit-id' }).receipt, null);
    assert.deepEqual(f.client.call('export'), before);

    for (const [marker, expected] of [[null, 'MIGRATION_REQUIRED'], ['unsupported', 'NATIVE_STATE_CONFLICT']]) {
      database.prepare('DELETE FROM meta WHERE key=?').run('taskProjectionVersion');
      if (marker !== null) database.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run('taskProjectionVersion', marker);
      policyCalls = 0;
      const requestId = 'projection-' + expected;
      assert.throws(() => store.createTask({
        id: requestId, title: 'Require projection admission', acceptance: 'Refuse before external policy.',
      }, { actor: ACTOR, requestId }), code(expected));
      assert.equal(policyCalls, 0, expected + ' must precede trusted policy observations');
      assert.equal(f.client.call('getRequest', { requestId }).receipt, null);
      assert.deepEqual(f.client.call('export'), before);
    }
  } finally {
    try { store.close(); } finally { database.close(); }
  }
});
