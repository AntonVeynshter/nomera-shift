// Project history and request
// lookup through MCP read role-policy records instead of failing on them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../src/store.mjs';
import { projectHistoryMetadata } from '../src/history-metadata.mjs';
import { projectRequestMetadata } from '../src/request-metadata.mjs';

const projectId = 'policy-history-metadata';
const CHIEF = 'shift-chief-architect';
const A = { sessionUuid: '10000000-0000-4000-8000-000000000001', name: 'Coordinator A', role: 'coordinator' };

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'shift-policy-history-'));
  const store = openStore({ dbPath: join(root, 'state.sqlite'), projectId, initialize: true,
    rolePolicies: { [CHIEF]: { capacity: 1 } }, authorize: () => true,
    rolePolicyAuthority: { roleIds: [CHIEF], bootstrapCoordinatorSessionUuids: [A.sessionUuid] } });
  t.after(() => { try { store.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  store.createTask({ id: 'authority', title: 'Authority', acceptance: 'Hold the role.', role: CHIEF },
    { actor: A, requestId: 'authority-create', expectedRevision: null });
  const created = store.getTask('authority');
  store.claimTask('authority', {}, { actor: A, requestId: 'authority-claim', expectedRevision: created.revision,
    assignmentId: null, assignmentGeneration: created.assignmentGeneration });
  store.updateRolePolicy({ upsert: [{ id: CHIEF, capacity: 1, criticality: 'critical' }, { id: 'ops', capacity: 2 }],
    coordinatorSessionUuids: [A.sessionUuid] }, { actor: A, requestId: 'policy-1', expectedPolicyRevision: null });
  store.updateRolePolicy({ upsert: [{ id: 'ops', capacity: 3 }] },
    { actor: A, requestId: 'policy-2', expectedPolicyRevision: 1 });
  store.createTask({ id: 'after', title: 'After the policy', acceptance: 'Read past it.', role: 'ops' },
    { actor: A, requestId: 'after-create', expectedRevision: null });
  return store;
}

test('project history through the MCP projection reads past role-policy events', t => {
  const store = fixture(t);
  const page = store.events({ afterSeq: 0, taskId: null, limit: 100 });
  const projected = projectHistoryMetadata(page, { projectId, afterSeq: 0, taskId: null, limit: 100 });
  assert.equal(projected.items.length, page.items.length);
  assert.deepEqual(projected.items.map(item => [item.action, item.taskId, item.subjectKind ?? null,
    item.beforeRevision, item.afterRevision]), [
    ['create', 'authority', null, 0, 1],
    ['claim', 'authority', null, 1, 2],
    ['role_policy_update', null, 'role_policy', null, 1],
    ['role_policy_update', null, 'role_policy', 1, 2],
    ['create', 'after', null, 0, 1],
  ]);
  assert.equal(projected.nextSeq, page.items.at(-1).seq);
  // A page that starts at the policy event and one filtered by task both work.
  const policySeq = projected.items[2].seq;
  const tail = store.events({ afterSeq: policySeq - 1, taskId: null, limit: 1 });
  assert.equal(projectHistoryMetadata(tail, { projectId, afterSeq: policySeq - 1, taskId: null, limit: 1 })
    .items[0].subjectKind, 'role_policy');
  const filtered = store.events({ afterSeq: 0, taskId: 'after', limit: 100 });
  assert.deepEqual(projectHistoryMetadata(filtered, { projectId, afterSeq: 0, taskId: 'after', limit: 100 })
    .items.map(item => item.taskId), ['after']);
});

test('the history projection still refuses malformed or mislabelled role-policy rows', t => {
  const store = fixture(t);
  const page = store.events({ afterSeq: 0, taskId: null, limit: 100 });
  const index = page.items.findIndex(item => item.action === 'role_policy_update');
  const project = items => projectHistoryMetadata({ ...page, items }, { projectId, afterSeq: 0, taskId: null, limit: 100 });
  const edit = change => page.items.map((item, i) => i === index ? { ...structuredClone(item), ...change } : item);
  assert.throws(() => project(edit({ action: 'claim' })), /invalid/);
  assert.throws(() => project(edit({ afterRevision: 2 })), /invalid/, 'A first policy revision must be 1.');
  assert.throws(() => projectHistoryMetadata(page, { projectId, afterSeq: 0, taskId: 'authority', limit: 100 }), /invalid/,
    'A task-filtered page cannot contain a project event.');
});

test('request lookup through the MCP projection answers for a role-policy request', t => {
  const store = fixture(t);
  for (const [requestId, revision] of [['policy-1', 1], ['policy-2', 2]]) {
    const receipt = store.getRequest(requestId);
    assert.ok(receipt, requestId);
    const projected = projectRequestMetadata(receipt, { projectId, requestId });
    assert.equal(projected.ok, true);
    assert.equal(projected.operation, 'role_policy_update');
    assert.equal(projected.subjectKind, 'role_policy');
    assert.equal(projected.taskId, null);
    assert.equal(projected.revision, revision);
    assert.ok(Number.isSafeInteger(projected.eventSeq) && projected.eventSeq > 0);
  }
  const task = projectRequestMetadata(store.getRequest('authority-claim'), { projectId, requestId: 'authority-claim' });
  assert.equal(task.taskId, 'authority');
  assert.equal(Object.hasOwn(task, 'subjectKind'), false, 'Task request metadata is unchanged.');
  const receipt = store.getRequest('policy-1');
  const foreign = structuredClone(receipt);
  foreign.result.target.id = 'another-project';
  assert.throws(() => projectRequestMetadata(foreign, { projectId, requestId: 'policy-1' }), /invalid/);
});
