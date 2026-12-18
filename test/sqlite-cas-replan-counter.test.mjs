import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  instrumentCasReplanSource, loadStoreWithCasReplanCounter, retainCasReplanSnapshot,
} from './support/sqlite-cas-replan-counter.mjs';

const storeModuleURL = new URL('../src/store.mjs', import.meta.url).href;
const observer = await loadStoreWithCasReplanCounter(storeModuleURL, { observeAdmission: true });
const { openStore } = observer.storeModule;

// Current task reads are used only immediately after a known fresh commit.
// Historical replay assertions below compare the actual short receipts unchanged.
function taskAfterFreshCommit(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

function fixture(t, name, settingsOverrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-cas-counter-' + name + '-'));
  const settings = { dbPath: join(directory, 'coordination.sqlite'), projectId: 'counter-' + name, ...settingsOverrides };
  const handles = [];
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const open = options => {
    const handle = openStore({ ...settings, ...options });
    handles.push(handle);
    return handle;
  };
  return { settings, open };
}

test('load counter observes no disjoint replan and retains exact reopened receipt replay', t => {
  const f = fixture(t, 'disjoint');
  const peer = f.open({ initialize: true });
  const actor = { sessionUuid: randomUUID(), name: 'Counter fixture' };
  const requestId = randomUUID(), peerRequestId = randomUUID();
  const input = { id: 'primary', title: 'Primary', acceptance: 'Retain exact receipt.' };
  let hooks = 0, peerResult;
  const primary = f.open({
    leaseMs: 100,
    authorize() {
      hooks++;
      assert.equal(hooks, 1, 'The external observation runs exactly once.');
      peerResult = peer.createTask({
        id: 'peer', title: 'Unrelated ledger writer', acceptance: 'Retain the peer event.',
      }, { requestId: peerRequestId, actor });
      return true;
    },
  });
  const before = observer.readReplans();
  const result = primary.createTask(input, { requestId, actor }, { includeOutcome: true });
  assert.equal(result.replayed, false);
  assert.equal(observer.readReplans() - before, 0);
  assert.equal(result.result.eventSeq, 2);
  assert.equal(peerResult.eventSeq, 1);
  assert.equal(hooks, 1);
  const receipt = primary.getRequest(requestId);
  primary.close();
  const reopened = f.open();
  const replay = reopened.createTask(input, { requestId, actor }, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, result.result);
  assert.equal(observer.readReplans() - before, 0, 'A reopened historical replay adds no replan.');
  assert.deepEqual(reopened.getRequest(requestId), receipt);
  assert.deepEqual(reopened.events().items.map(event => [event.seq, event.details.requestId]),
    [[1, peerRequestId], [2, requestId]]);
  assert.equal(hooks, 1);
});

test('load counter observes one actual guarded role replan and no reopened receipt replay', t => {
  const f = fixture(t, 'role-guard', {
    now: () => 2000000000000, leaseMs: 60000,
    rolePolicies: { reviewer: { capacity: 1 } },
  });
  const peer = f.open({ initialize: true });
  const actor = { sessionUuid: randomUUID(), name: 'Counter role holder' };
  const task = taskAfterFreshCommit(peer, peer.createTask({
    id: 'guarded-role-task', title: 'Claim a guarded role', role: 'reviewer',
    acceptance: 'Keep the real internal collection guard.',
  }, { requestId: randomUUID(), actor }));
  const requestId = randomUUID(), peerRequestId = randomUUID();
  const context = { requestId, actor, expectedRevision: task.revision,
    assignmentId: null, assignmentGeneration: task.assignmentGeneration };
  let hooks = 0, peerResult;
  const primary = f.open({
    authorize(observation) {
      hooks++;
      assert.equal(hooks, 1, 'The real cached replan reuses this external observation.');
      assert.equal(observation.action, 'claim');
      peerResult = peer.createTask({
        id: 'unrelated-peer', title: 'Advance the ledger outside the observed role',
        acceptance: 'Keep the peer receipt.',
      }, { requestId: peerRequestId, actor });
      return true;
    },
  });
  const before = observer.readReplans();
  const result = primary.claimTask(task.id, {}, context, { includeOutcome: true });
  assert.equal(result.replayed, false);
  assert.equal(observer.readReplans() - before, 1,
    'An internal role collection still performs one actual guarded cached replan.');
  assert.equal(peerResult.eventSeq, 2);
  assert.equal(result.result.eventSeq, 3);
  const claimed = taskAfterFreshCommit(primary, result.result);
  assert.equal(result.result.target.id, task.id);
  assert.equal(result.result.revision, task.revision + 1);
  assert.equal(result.result.result.assignmentId, claimed.assignment.id);
  assert.equal(result.result.result.assignmentGeneration, claimed.assignment.generation);
  assert.equal(result.result.result.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(claimed.assignment.holder.sessionUuid, actor.sessionUuid);
  assert.equal(hooks, 1);
  const receipt = primary.getRequest(requestId);
  const events = primary.events({ limit: 1000 }).items;
  assert.deepEqual(receipt.result, result.result);
  primary.close();
  const reopened = f.open();
  const replay = reopened.claimTask(task.id, {}, context, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, result.result);
  assert.deepEqual(reopened.getRequest(requestId), receipt);
  assert.deepEqual(reopened.events({ limit: 1000 }).items, events);
  assert.equal(observer.readReplans() - before, 1, 'Historical replay invokes no additional replan.');
  assert.equal(hooks, 1);
});

test('load counter excludes a real ledger conflict refused by an observed-task guard', t => {
  const f = fixture(t, 'guard');
  const peer = f.open({ initialize: true });
  const actor = { sessionUuid: randomUUID(), name: 'Counter observed guard' };
  const policy = taskAfterFreshCommit(peer, peer.createTask({
    id: 'policy', title: 'Observed card', acceptance: 'Retain original observation.',
  }, { requestId: randomUUID(), actor }));
  const requestId = randomUUID(), peerRequestId = randomUUID();
  let hooks = 0, primary;
  primary = f.open({
    authorize() {
      hooks++;
      assert.equal(hooks, 1);
      const observed = primary.getTask(policy.id);
      peer.commentTask(policy.id, { text: 'Change the registered observation.' },
        { requestId: peerRequestId, actor, expectedRevision: observed.revision });
      return true;
    },
  });
  const before = observer.readReplans();
  assert.throws(() => primary.createTask({
    id: 'refused-target', title: 'Refused', acceptance: 'No stale authorization.',
  }, { requestId, actor }), error => error.code === 'STORE_BUSY' && error.details.retryable === false);
  assert.equal(observer.readReplans(), before, 'A classified refusal does not invoke the replan.');
  assert.equal(hooks, 1);
  assert.equal(primary.getRequest(requestId), null);
  assert.throws(() => primary.getTask('refused-target'), { code: 'TASK_NOT_FOUND' });
  assert.ok(peer.getRequest(peerRequestId));
  assert.equal(peer.events().items.length, 2);
});

test('load counter refuses missing, duplicated or changed replan edges and cached Store imports', async () => {
  const source = readFileSync(new URL('../src/store.mjs', import.meta.url), 'utf8');
  const transformed = instrumentCasReplanSource(source);
  assert.equal(transformed.proof.edgeOccurrences, 1);
  assert.notEqual(transformed.proof.sourceSha256, transformed.proof.instrumentedSha256);
  for (const altered of [
    source.replace('return replan();', 'return undefined;'),
    source + '\n// return replan();\n',
    source.replace('hookCache.retrying = true;', 'hookCache.retrying = false;'),
    transformed.source,
  ]) {
    assert.throws(() => instrumentCasReplanSource(altered), { code: 'CAS_REPLAN_COUNTER_INVALID' });
  }
  await assert.rejects(loadStoreWithCasReplanCounter(storeModuleURL), { code: 'CAS_REPLAN_COUNTER_INVALID' });
  assert.equal(observer.instrumentation.transformedLoads, 1);
});

test('load telemetry retains cumulative counts once and refuses missing or regressing evidence', () => {
  let retained;
  for (const replans of [0, 3, 3, 8]) retained = retainCasReplanSnapshot(retained,
    { version: 1, available: true, replans }, true);
  assert.equal(retained.latest, 8, 'Repeated snapshots are not added to the operation count.');
  assert.equal(retained.reports, 4);
  assert.throws(() => retainCasReplanSnapshot(retained,
    { version: 1, available: true, replans: 7 }, true), { code: 'CAS_REPLAN_COUNTER_INVALID' });
  assert.throws(() => retainCasReplanSnapshot(retained, null, true), { code: 'CAS_REPLAN_COUNTER_INVALID' });
  const legacy = retainCasReplanSnapshot(undefined, { version: 1, available: false, replans: null }, false);
  assert.equal(legacy.latest, null);
  assert.throws(() => retainCasReplanSnapshot(legacy,
    { version: 1, available: false, replans: 0 }, false), { code: 'CAS_REPLAN_COUNTER_INVALID' });
});

test('load admission observer reads the actual private client without changing Store API or history', t => {
  const f = fixture(t, 'admission-observer');
  const store = f.open({ initialize: true });
  const actor = { sessionUuid: randomUUID(), name: 'Admission observer fixture' };
  const receipt = store.createTask({ id: 'actual', title: 'Actual client',
    acceptance: 'Observe only the existing client.' }, { requestId: randomUUID(), actor });
  const keys = Object.keys(store), events = store.events({ limit: 1000 });
  const replans = observer.readReplans();
  const actual = observer.readAdmission(store);
  assert.equal(actual.strategy, 'current');
  assert.equal(typeof actual.available, 'boolean');
  assert.equal(observer.instrumentation.admissionObserved, true);
  assert.equal(observer.readReplans(), replans);
  assert.deepEqual(Object.keys(store), keys);
  assert.deepEqual(store.events({ limit: 1000 }), events);
  assert.deepEqual(store.getRequest(receipt.requestId).result, receipt);
  assert.throws(() => observer.readAdmission({}), { code: 'LOAD_ADMISSION_OBSERVER_INVALID' });
  store.close();
  assert.equal(observer.readAdmission(store).strategy, 'current');
  const source = readFileSync(new URL('../src/store.mjs', import.meta.url), 'utf8');
  assert.throws(() => instrumentCasReplanSource(source + '\n  return store;\n}', { observeAdmission: true }),
    { code: 'CAS_REPLAN_COUNTER_INVALID' });
});
