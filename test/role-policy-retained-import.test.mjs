import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../src/canonical-json.mjs';
import { normalizeRolePolicyDelta } from '../src/role-policy.mjs';
import { prepareGrowthImport } from '../src/sqlite-growth-import.mjs';
import { importStore } from '../src/sqlite-import.mjs';

// Historical portable documents only. The import adapter uses an injected
// in-memory client: no Store, SQLite file, enrollment or owner proof is created.
const PROJECT = 'retained-role-import';
const OWNER = 'project.owner';
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111',
  name: 'Original policy executor', role: null };
const AT = '2026-12-13T00:00:00.000Z';
const NOW = '2026-12-13T01:00:00.000Z';
const clone = value => structuredClone(value);
const canonical = value => canonicalJson(value, { maxBytes: Number.MAX_SAFE_INTEGER });
const hash = value => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
const role = id => ({ id, title: 'Retained worker', criticality: 'normal',
  scope: 'project', resource: null, capacity: 1 });

function legacy(roleId = OWNER, removed = false) {
  const original = role(roleId);
  const data = { format: 'shift.sqlite-export.v2', projectId: PROJECT,
    tasks: [], resources: [], ledger: { seq: 0, nativeRevision: '0' },
    rolePolicy: { projectId: PROJECT, header: null, roles: [] },
    events: [], receipts: [] };
  for (let seq = 1; seq <= (removed ? 2 : 1); seq++) {
    const requestId = 'retained-policy-' + seq;
    const input = seq === 1 ? { upsert: [clone(original)] } : { remove: [roleId] };
    const header = { revision: seq, roleCount: seq === 1 ? 1 : 0,
      coordinatorSessionUuids: [], preparationClaimRoleIds: [] };
    const changed = seq === 1 ? [clone(original)] : [], removedIds = seq === 1 ? [] : [roleId];
    const request = { projectId: PROJECT, operation: 'role_policy_update',
      actor: clone(ACTOR), expectedPolicyRevision: seq === 1 ? null : seq - 1, input };
    data.events.push({ id: 'retained-policy-event-' + seq, seq, projectId: PROJECT,
      subjectKind: 'role_policy', taskId: null, action: request.operation,
      beforeRevision: seq === 1 ? null : seq - 1, afterRevision: seq, at: AT,
      actor: clone(ACTOR), details: { requestId,
        changedRoleIds: changed.map(value => value.id), removedRoleIds: removedIds } });
    data.receipts.push({ requestId, digest: hash(request), operation: request.operation, at: AT,
      request, result: { projectId: PROJECT, header: clone(header), changed,
        removed: removedIds, eventSeq: seq, requestId } });
    data.ledger = { seq, nativeRevision: String(seq) };
    data.rolePolicy = { projectId: PROJECT, header, roles: clone(changed) };
  }
  return data;
}

function portable(version, roleId = OWNER) {
  const data = legacy(roleId);
  if (version === 2) return data;
  return { ...data, format: 'shift.sqlite-export.v' + version,
    requestEvents: data.events.map((event, index) => ({
      requestId: event.details.requestId, digest: data.receipts[index].digest,
      operation: event.action, actorId: ACTOR.sessionUuid, at: event.at, eventSeq: event.seq,
    })), receipts: [] };
}

const prepare = data => prepareGrowthImport(data, { projectId: PROJECT, nowUtc: NOW });
function throughAdapter(data) {
  const calls = [];
  const result = importStore({ projectId: PROJECT, data, client: {
    call(operation, input) { calls.push({ operation, data: input.data }); return 'synthetic-import'; },
  } });
  assert.equal(result, 'synthetic-import');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].operation, 'import');
  return calls[0].data;
}

for (const version of [2, 3, 4, 5]) {
  for (const roleId of [OWNER, 'ordinary.worker', 'project.owner.observer']) {
    test('portable v' + version + ' retains the historical catalogue row ' + roleId, () => {
      const data = portable(version, roleId), before = clone(data);
      const out = prepare(data);
      assert.deepEqual(out.rolePolicy, before.rolePolicy);
      assert.equal(Object.hasOwn(out.rolePolicy.header, 'projectOwner'), false);
      assert.deepEqual(out.events.map(value => value.event), before.events);
      assert.deepEqual(data, before);
    });
  }
}

for (const version of [2, 3]) {
  test('import adapter preserves the retained owner-named role in v' + version, () => {
    const data = portable(version), before = clone(data);
    const out = throughAdapter(data);
    assert.deepEqual(out.rolePolicy, before.rolePolicy);
    assert.deepEqual(out.events, before.events);
    assert.equal(Object.hasOwn(out.rolePolicy.header, 'projectOwner'), false);
    assert.deepEqual(data, before);
  });
}

for (const [label, read] of [['growth', prepare], ['legacy adapter', throughAdapter]]) {
  test(label + ' validates historical owner upsert and removal with an empty final catalogue', () => {
    const data = legacy(OWNER, true), before = clone(data);
    const out = read(data);
    assert.deepEqual(out.rolePolicy, before.rolePolicy);
    assert.deepEqual(out.rolePolicy.roles, []);
    assert.equal(out.rolePolicy.header.revision, 2);
    assert.deepEqual(data, before);
  });
}

test('retained definitions and original policy history remain strictly validated', () => {
  const mutations = [
    { code: 'INVALID_ROLE_REGISTRY', change(data) { data.rolePolicy.roles[0].capacity = -1; } },
    { code: 'LEGACY_EXPORT_INVALID', change(data) {
      data.receipts[0].result.changed[0].id = 'different.worker';
    } },
    { code: 'INVALID_ROLE_POLICY', change(data) {
      data.receipts[0].request.input.remove = [OWNER];
      data.receipts[0].digest = hash(data.receipts[0].request);
    } },
  ];
  for (const { code, change } of mutations) {
    for (const read of [prepare, throughAdapter]) {
      const data = legacy(); change(data);
      const before = clone(data);
      const expected = read === prepare ? code : 'LEGACY_EXPORT_INVALID';
      assert.throws(() => read(data), error => error.code === expected);
      assert.deepEqual(data, before);
    }
  }
});

test('fresh owner worker-upsert refusal retains its precedence over overlap and settings', () => {
  for (const extra of [{ remove: [OWNER] }, { coordinatorSessionUuids: ['not-a-uuid'] },
    { preparationClaimRoleIds: [null] }]) {
    const input = { upsert: [role(OWNER)], ...extra }, before = clone(input);
    assert.throws(() => normalizeRolePolicyDelta(input),
      error => error.code === 'PROJECT_OWNER_NOT_WORKER_ROLE');
    assert.deepEqual(input, before);
  }
  assert.throws(() => normalizeRolePolicyDelta({ upsert: [role(OWNER)], remove: [null] }),
    error => error.code === 'INVALID_ROLE_POLICY');
  assert.throws(() => normalizeRolePolicyDelta({ upsert: [{ ...role(OWNER), capacity: 0 }] }),
    error => error.code === 'INVALID_ROLE_REGISTRY');
});
