import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { beadsOptions } from './support/beads.mjs';

// These fixtures use native SQLite. They never open a user's project,
// launch a workload, or alter the system clock. The worker branch is the same
// source file so the synchronized CAS test needs no additional test executable.
const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
  ...extra,
});
const criterion = 'Bind only the named fixture resource; preserve the exact acceptance criterion, existing assignment and operation history.';
const tempRoot = () => resolve(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || tmpdir());

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tempRoot(), 'shift-bind-resource-'));
  const settings = { dbPath: join(root, 'beads'), projectId: 'bind-resource-fixture', ...beadsOptions(), ...options };
  const stores = [], workers = [];
  const open = extra => {
    const store = openStore({ ...settings, ...extra });
    stores.push(store);
    return store;
  };
  t.after(async () => {
    await Promise.allSettled(workers.map(worker => worker.terminate()));
    for (const store of stores) { try { store.close(); } catch {} }
    rmSync(root, { recursive: true, force: true });
  });
  const store = open({ initialize: true }), actor = person('Resource binding fixture owner');
  // Only observe current state immediately after a fresh write. Replayed
  // acknowledgements below must remain independent of the later task.
  const fresh = receipt => {
    assert.equal(receipt.target.kind, 'task');
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    const task = store.getTask(receipt.target.id);
    assert.equal(task.revision, receipt.revision);
    assert.equal(task.state, receipt.result.state);
    return task;
  };
  const create = (input = {}) => fresh(store.createTask({ title: 'Preserve the original task while binding a resource', acceptance: criterion, ...input }, context(actor)));
  const claim = (task, who = actor) => fresh(store.claimTask(task.id, {}, context(who, task)));
  return { root, settings, stores, workers, store, actor, open, create, claim, fresh };
}

function durableSnapshot(store, id) {
  return { task: store.getTask(id), events: store.events({ taskId: id, limit: 1000 }).items };
}

function refused(f, task, input, code, ctx = context(f.actor, task), store = f.store) {
  const before = durableSnapshot(f.store, task.id);
  assert.throws(() => store.bindResource(task.id, input, ctx), { code });
  assert.deepEqual(durableSnapshot(f.store, task.id), before, 'refusal must not write task or event');
  assert.ok(!f.store.getRequest(ctx.requestId), 'refusal must not leave a success receipt');
}

function invariantFields(task) {
  const { resource, revision, updatedAt, ...unchanged } = task;
  return unchanged;
}

function fixtureTrust({ action }) {
  return ['finish', 'author_acceptance', 'wait_release'].includes(action) ? true : undefined;
}

if (!isMainThread && workerData?.kind === 'bind-resource-race') {
  let store;
  try {
    const barrier = new Int32Array(workerData.barrier);
    store = openStore({
      ...workerData.settings, initialize: false,
      authorize: ({ action }) => {
        if (action === 'bind_resource') {
          parentPort.postMessage({ type: 'ready' });
          if (Atomics.wait(barrier, 0, 0, 20000) === 'timed-out') throw new Error('Both binding snapshots did not reach the fixture barrier.');
        }
        return undefined;
      },
    });
    const result = store.bindResource(workerData.task.id, { resource: workerData.resource }, workerData.context);
    parentPort.postMessage({ type: 'done', ok: true, result });
  } catch (error) {
    parentPort.postMessage({ type: 'done', ok: false, code: error.code, message: error.message });
  } finally {
    store?.close();
  }
} else {
  test('binding keeps the original assignment generation after another handover and reopen', t => {
    const f = fixture(t);
    const next = person('Second holder');
    const created = f.store.createTask({ title: 'Bind after handover', acceptance: criterion }, context(f.actor));
    const id = created.target.id;
    f.store.claimTask(id, {}, context(f.actor, f.store.getTask(id)));
    f.store.transferTask(id, { to: next, reason: 'Record a noninitial binding generation.' },
      context(f.actor, f.store.getTask(id)));
    const held = f.store.getTask(id);
    assert.ok(held.assignmentGeneration > 1);
    const request = context(next, held);
    const bound = f.store.bindResource(id, { resource: 'fixture:retained-generation' }, request);
    f.store.transferTask(id, { to: f.actor, reason: 'Advance the current generation after binding.' },
      context(next, f.store.getTask(id)));

    const reopened = f.open({ initialize: false });
    const current = reopened.getTask(id);
    assert.equal(current.assignmentGeneration, held.assignmentGeneration + 1);
    const event = reopened.events({ taskId: id }).items.find(row => row.seq === bound.eventSeq);
    assert.equal(event.action, 'bind_resource');
    assert.equal(event.details.requestId, request.requestId);
    assert.equal(event.beforeRevision, request.expectedRevision);
    assert.equal(event.details.assignmentBefore, request.assignmentId);
    assert.equal(event.details.assignmentGenerationBefore, request.assignmentGeneration);
    assert.deepEqual(reopened.getRequest(request.requestId).result, bound);
  });

  test('binding persists one resource and preserves the entire task contract and lease', t => {
    let time = Date.now();
    const f = fixture(t, { now: () => time });
    let task = f.claim(f.create({ acceptance: 'Exact criterion:\n  preserve spaces, punctuation and Unicode \u03b1.\n' }));
    const before = structuredClone(task);
    const eventsBefore = f.store.events({ taskId: task.id }).items;
    const ctx = context(f.actor, task);
    time += 1000;
    const result = f.store.bindResource(task.id, { resource: 'fixture:camera-1.primary' }, ctx);
    task = f.fresh(result);
    assert.equal(task.resource, 'fixture:camera-1.primary');
    assert.equal(task.revision, before.revision + 1);
    assert.equal(task.updatedAt, new Date(time).toISOString());
    assert.deepEqual(invariantFields(task), invariantFields(before));
    assert.equal(JSON.stringify(task.acceptance), JSON.stringify(before.acceptance));
    assert.deepEqual(task.assignment, before.assignment, 'binding must not renew the lease');
    assert.equal(task.run, null);
    assert.deepEqual(task.runHistory, []);
    const events = f.store.events({ taskId: task.id }).items;
    assert.equal(events.length, eventsBefore.length + 1);
    assert.equal(events.at(-1).action, 'bind_resource');
    assert.deepEqual(events.at(-1).details.resourceBefore, null);
    assert.equal(events.at(-1).details.resourceAfter, task.resource);
    assert.equal(events.at(-1).details.requestId, ctx.requestId);
    assert.deepEqual(f.store.getRequest(ctx.requestId).result, result);
    assert.deepEqual(f.open({ initialize: false }).getTask(task.id), task, 'reopening the real store must recover the bound task');
  });

  test('an exact receipt replays after transfer and expiry, while changed intent is refused', t => {
    let time = Date.now();
    const f = fixture(t, { now: () => time });
    let task = f.claim(f.create());
    const input = { resource: 'fixture:replay' }, ctx = context(f.actor, task);
    const original = f.store.bindResource(task.id, input, ctx);
    const recipient = person('Transferred fixture owner');
    const bound = f.fresh(original);
    task = f.fresh(f.store.transferTask(task.id, {
      to: recipient, reason: 'Exercise original receipt recovery under a new assignment.',
    }, context(f.actor, bound)));
    time = Date.parse(task.assignment.expiresAt) + 1;
    const before = durableSnapshot(f.store, task.id);
    assert.deepEqual(f.store.bindResource(task.id, input, ctx), original);
    assert.deepEqual(durableSnapshot(f.store, task.id), before, 'replay must not restore the old holder or renew any lease');
    assert.throws(() => f.store.bindResource(task.id, { resource: 'fixture:different-intent' }, ctx), { code: 'REQUEST_ID_CONFLICT' });
    assert.deepEqual(durableSnapshot(f.store, task.id), before);
  });

  test('invalid resource IDs and input shapes leave no task, event or receipt writes', t => {
    const f = fixture(t), task = f.claim(f.create());
    const invalid = [
      null, [], {}, { resource: null }, { resource: 7 }, { resource: '' },
      { resource: 'has space' }, { resource: ' leading' }, { resource: 'trailing ' },
      { resource: '-leading' }, { resource: 'path/name' }, { resource: 'path\\name' },
      { resource: 'line\nbreak' }, { resource: '\u03b1' }, { resource: 'a'.repeat(129) },
      { resource: 'fixture:valid', extra: true },
      { resource: 'fixture:valid', acceptance: 'Do not replace the criterion.' },
    ];
    for (const input of invalid) refused(f, task, input, 'INVALID_INPUT');
  });

  test('the one-character and 128-character portable ID boundaries are accepted', t => {
    const f = fixture(t);
    for (const resource of ['A', '9' + 'a._:-'.repeat(25) + 'zz']) {
      assert.ok(resource.length === 1 || resource.length === 128);
      const task = f.claim(f.create());
      assert.equal(f.fresh(f.store.bindResource(task.id, { resource }, context(f.actor, task))).resource, resource);
    }
  });

  test('current holder, revision, assignment and policy fences are enforced without writes', t => {
    let time = Date.now();
    const f = fixture(t, { now: () => time }), task = f.claim(f.create());
    const input = { resource: 'fixture:fences' };
    refused(f, task, input, 'STALE_ASSIGNMENT', context(person('Foreign fixture session'), task));
    refused(f, task, input, 'STALE_ASSIGNMENT', context(f.actor, task, { assignmentId: randomUUID() }));
    refused(f, task, input, 'REVISION_CONFLICT', context(f.actor, task, { expectedRevision: task.revision - 1 }));
    const missing = context(f.actor, task);
    delete missing.expectedRevision;
    refused(f, task, input, 'REVISION_REQUIRED', missing);
    const denied = f.open({ initialize: false, authorize: ({ action }) => action === 'bind_resource' ? false : undefined });
    refused(f, task, input, 'NOT_AUTHORIZED', context(f.actor, task), denied);
    time = Date.parse(task.assignment.expiresAt);
    refused(f, task, input, 'ASSIGNMENT_EXPIRED');
  });

  test('open and finalized tasks cannot acquire a new resource', t => {
    const f = fixture(t, { authorize: fixtureTrust, verifyEvidence: () => true });
    const open = f.create();
    refused(f, open, { resource: 'fixture:open' }, 'STALE_ASSIGNMENT');
    let task = f.claim(f.create());
    task = f.fresh(f.store.finishTask(task.id, { verification: { ref: 'fixture:trusted-completed-criterion' } }, context(f.actor, task)));
    assert.equal(task.state, 'completed');
    refused(f, task, { resource: 'fixture:finished' }, 'TASK_FINALIZED');
  });

  test('a resource already set at creation or binding cannot be replaced, even by the same ID', t => {
    const f = fixture(t);
    let task = f.claim(f.create({ resource: 'fixture:created-resource' }));
    refused(f, task, { resource: task.resource }, 'RESOURCE_ALREADY_BOUND');
    refused(f, task, { resource: 'fixture:replacement' }, 'RESOURCE_ALREADY_BOUND');
    task = f.claim(f.create());
    task = f.fresh(f.store.bindResource(task.id, { resource: 'fixture:later-bound' }, context(f.actor, task)));
    refused(f, task, { resource: task.resource }, 'RESOURCE_ALREADY_BOUND');
    refused(f, task, { resource: 'fixture:another-replacement' }, 'RESOURCE_ALREADY_BOUND');
  });

  test('every existing run state refuses binding through public wait and resume transitions', t => {
    const f = fixture(t, { verifyInspection: () => true });
    for (const state of ['uninspected', 'running', 'completed', 'failed', 'unknown']) {
      let task = f.claim(f.create());
      const runId = 'fixture-run-' + state;
      task = f.fresh(f.store.waitTask(task.id, { run: { runId }, nextAction: 'Inspect the already linked fixture operation.', release: false }, context(f.actor, task)));
      if (state !== 'uninspected') {
        task = f.fresh(f.store.resumeTask(task.id, { inspection: { runId, state } }, context(f.actor, task)));
      }
      assert.equal(task.run.state, state);
      refused(f, task, { resource: 'fixture:no-late-bind-' + state }, 'RUN_CONFLICT');
    }
  });

  test('author rejection archives a completed run and the reclaimed task still refuses binding', t => {
    const f = fixture(t, { authorize: fixtureTrust, verifyEvidence: () => true, verifyInspection: () => true });
    let task = f.claim(f.create({ acceptance: { criterion, requiresAuthorAcceptance: true } }));
    task = f.fresh(f.store.waitTask(task.id, { run: { runId: 'fixture-original-run' }, nextAction: 'Inspect the original result.', release: false }, context(f.actor, task)));
    task = f.fresh(f.store.resumeTask(task.id, { inspection: { runId: 'fixture-original-run', state: 'completed' } }, context(f.actor, task)));
    task = f.fresh(f.store.finishTask(task.id, { verification: { ref: 'fixture:trusted-original-result' } }, context(f.actor, task)));
    assert.equal(task.state, 'awaiting_author');
    refused(f, task, { resource: 'fixture:awaiting-author' }, 'TASK_FINALIZED');
    task = f.fresh(f.store.recordAuthorAcceptance(task.id, { decision: 'rejected', evidence: 'fixture:author-requires-correction' }, context(f.actor, task)));
    task = f.claim(task);
    assert.equal(task.state, 'in_progress');
    assert.equal(task.run, null);
    assert.equal(task.runHistory[0].runId, 'fixture-original-run');
    refused(f, task, { resource: 'fixture:archived-run' }, 'RUN_CONFLICT');
  });

  test('another live lease or an unresolved operation after release or expiry keeps the resource busy', t => {
    let time = Date.now();
    const f = fixture(t, { now: () => time, authorize: fixtureTrust, verifyInspection: () => true });
    for (const mode of ['live', 'released-run', 'expired-run']) {
      const resource = 'fixture:occupied-' + mode;
      let holder = f.claim(f.create({ resource }));
      if (mode !== 'live') {
        const run = { runId: 'fixture-' + mode, resourceId: resource };
        holder = f.fresh(f.store.waitTask(holder.id, { run, inspection: { ...run, state: 'running' }, nextAction: 'Observe the same operation; do not start another.', release: mode === 'released-run' }, context(f.actor, holder)));
        if (mode === 'released-run') assert.equal(holder.assignment, null);
        else time = Date.parse(holder.assignment.expiresAt) + 1;
      }
      const contender = f.claim(f.create());
      refused(f, contender, { resource }, 'RESOURCE_BUSY');
      assert.deepEqual(f.store.getTask(holder.id), holder, 'the existing operation and owner must be preserved');
    }
  });

  test('two real pre-commit snapshots competing for one resource admit exactly one binding', { timeout: 60000 }, async t => {
    const f = fixture(t);
    const tasks = [f.claim(f.create()), f.claim(f.create())];
    const resource = 'fixture:atomic-exclusive', barrier = new SharedArrayBuffer(4);
    const contexts = tasks.map(task => context(f.actor, task));
    const before = tasks.map(task => durableSnapshot(f.store, task.id));
    const outcomes = await new Promise((resolveRace, rejectRace) => {
      const results = new Array(2), ready = new Set(), exited = new Set();
      const timer = setTimeout(() => rejectRace(new Error('The binding race did not finish in its bounded fixture interval.')), 45000);
      const finish = () => {
        if (results.every(Boolean) && results.filter(Boolean).length === 2 && exited.size === 2) {
          clearTimeout(timer); resolveRace(results);
        }
      };
      const reject = error => { clearTimeout(timer); rejectRace(error); };
      tasks.forEach((task, index) => {
        const worker = new Worker(new URL(import.meta.url), {
          execArgv: [],
          workerData: { kind: 'bind-resource-race', settings: f.settings, task, resource, context: contexts[index], barrier },
        });
        f.workers.push(worker);
        worker.on('message', message => {
          if (message.type === 'ready') {
            ready.add(index);
            if (ready.size === 2) { Atomics.store(new Int32Array(barrier), 0, 1); Atomics.notify(new Int32Array(barrier), 0, 2); }
          }
          if (message.type === 'done') { results[index] = message; finish(); }
        });
        worker.once('error', reject);
        worker.once('exit', code => {
          exited.add(index);
          if (code !== 0 || !results[index]) reject(new Error('Binding fixture worker exited without a complete result: ' + code));
          else finish();
        });
      });
    });
    assert.equal(outcomes.filter(result => result.ok).length, 1);
    const winner = outcomes.findIndex(result => result.ok), loser = 1 - winner;
    assert.equal(outcomes[loser].code, 'RESOURCE_BUSY', 'the stale CAS must classify the proposed resource freshly');
    const bound = f.fresh(outcomes[winner].result);
    assert.equal(bound.id, tasks[winner].id);
    assert.equal(bound.resource, resource);
    assert.deepEqual(f.store.getRequest(contexts[winner].requestId).result, outcomes[winner].result);
    assert.deepEqual(durableSnapshot(f.store, tasks[loser].id), before[loser]);
    assert.ok(!f.store.getRequest(contexts[loser].requestId));
    assert.equal(f.store.events({ limit: 1000 }).items.filter(event => event.action === 'bind_resource').length, 1);
  });

  test('the real helper rejects a lease that passed the fixture policy clock but expired before commit', t => {
    const initialTime = Date.now();
    let stepping = false, expiresAt, clockReads = 0;
    const f = fixture(t, { leaseMs: 1000, now: () => {
      if (!stepping) return initialTime;
      // The same injected clock is used by policy and the in-process engine.
      // Policy sees one remaining millisecond; the subsequent commit sees expiry.
      return clockReads++ === 0 ? expiresAt - 1 : expiresAt;
    } });
    const task = f.claim(f.create());
    expiresAt = Date.parse(task.assignment.expiresAt);
    assert.equal(expiresAt, initialTime + 1000);
    const reader = createSqliteClient({
      dbPath: f.settings.dbPath, projectId: f.settings.projectId, readOnly: true,
    });
    try {
      const before = reader.call('snapshot');
      stepping = true;
      refused(f, task, { resource: 'fixture:commit-expired' }, 'ASSIGNMENT_EXPIRED');
      assert.ok(clockReads >= 2, 'Both policy and the real commit must observe the shared clock.');
      assert.deepEqual(reader.call('snapshot'), before, 'Expired commit must not write task, resource or ledger.');
    } finally { reader.close(); }
  });

  test('CLI bind-resource route, exact replay, help and parse refusals stay bounded', async t => {
    const root = mkdtempSync(join(tempRoot(), 'shift-bind-resource-cli-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const profile = initializeProject(root, { id: 'bind-resource-cli-fixture', ...beadsOptions() });
    openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: true }).close();
    const actor = person('CLI resource binding fixture owner');
    const call = async args => {
      // The fixture may itself be below another project; always address this SQLite store.
      const result = await runCLI([...args, '--project', root], {
        cwd: root, env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name }, openStore,
      });
      assert.ok(Buffer.byteLength(result.output) <= 2048, 'each CLI response must fit the bounded envelope');
      return { exitCode: result.exitCode, ...JSON.parse(result.output) };
    };
    const created = await call(['task', 'create', '--title', 'Retain one task through resource binding', '--acceptance', criterion]);
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.target.kind, 'task');
    const id = created.target.id;
    const claimed = await call(['task', 'claim', id]);
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const requestId = randomUUID();
    const args = ['task', 'bind-resource', id, '--resource', 'fixture:cli-resource', '--request-id', requestId];
    const bound = await call(args);
    assert.equal(bound.ok, true, JSON.stringify(bound));
    assert.equal(bound.operation, 'bind_resource');
    assert.deepEqual(bound.target, { kind: 'task', id });
    assert.equal(bound.revision, claimed.revision + 1);
    const current = await call(['task', 'show', id]);
    assert.equal(current.ok, true, JSON.stringify(current));
    assert.equal(current.task.resource, 'fixture:cli-resource');
    assert.equal(current.task.revision, bound.revision);
    const replay = await call(args);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true, 'the CLI must identify the historical committed result');
    assert.equal(replay.requestId, bound.requestId);
    assert.equal(replay.eventSeq, bound.eventSeq);
    assert.deepEqual(replay.target, bound.target);
    assert.equal(replay.revision, bound.revision);
    assert.match(bound.digest, /^[0-9a-f]{64}$/);
    assert.equal(replay.digest, bound.digest, 'omitted CLI fences must recover the original request fences for exact replay');
    assert.deepEqual(replay.result, bound.result);
    const conflict = await call(['task', 'bind-resource', id, '--resource', 'fixture:other', '--request-id', requestId]);
    assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
    const before = await call(['task', 'show', id]);
    assert.deepEqual(before.task, current.task, 'replay and conflict leave the bound task unchanged');
    const unknown = await call(['task', 'bind-resource', id, '--resource', 'fixture:other', '--unknown-bind-option', 'x']);
    assert.notEqual(unknown.exitCode, 0);
    assert.ok(unknown.error.code);
    const missing = await call(['task', 'bind-resource', id]);
    assert.notEqual(missing.exitCode, 0);
    const after = await call(['task', 'show', id]);
    assert.equal(after.ok, true);
    assert.deepEqual(after.task, before.task, 'parse refusals must leave the task unchanged; detail references are per response');
    const bindHelp = await call(['task', 'bind-resource', '--help']);
    assert.equal(bindHelp.exitCode, 0);
    assert.match(JSON.stringify(bindHelp), /bind-resource/);
    assert.match(JSON.stringify(bindHelp), /--resource/);
    const createHelp = await call(['task', 'create', '--help']);
    assert.equal(createHelp.exitCode, 0);
    assert.match(JSON.stringify(createHelp), /--resource/);
  });
}
