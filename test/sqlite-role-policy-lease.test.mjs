import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const PROJECT = 'sqlite-policy-lease';
const ACTOR = { sessionUuid: '8fcc4622-c56a-4535-a71b-45ca646879bd', name: 'Lease fixture', role: null };
const AT = new Date(1000).toISOString();
const hash = value => createHash('sha256').update(value).digest('hex');
const code = expected => cause => cause?.code === expected;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-policy-lease-'));
  const options = { dbPath: join(directory, 'authority.sqlite'), projectId: PROJECT };
  const clients = [];
  let clock = 1000;
  function open(more = {}) {
    const client = createSqliteClient({ ...options, now: () => clock, ...more });
    clients.push(client);
    return client;
  }
  t.after(() => {
    const failures = [];
    for (const client of clients) {
      try { client.close(); } catch (cause) { failures.push(cause); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned SQLite handles did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const client = open();
  client.call('init');
  return { options, client, open, setClock(value) { clock = value; } };
}

function role(id) {
  return { id, title: id, criticality: 'normal', scope: 'project', resource: null, capacity: 1 };
}

// Prepared storage inputs exercise the fence; held-role authorization belongs to the caller.
function policyCommand(client, requestId, { upsert = [], remove = [] } = {}) {
  const ids = [...upsert.map(value => value.id), ...remove];
  const view = client.call('snapshot', { projection: 'selected', roleIds: ids });
  const current = view.rolePolicy.header;
  const present = new Set(view.rolePolicy.roles.map(value => value.id));
  const removed = remove.filter(id => present.has(id));
  const header = {
    revision: (current?.revision ?? 0) + 1,
    roleCount: (current?.roleCount ?? 0) + upsert.filter(value => !present.has(value.id)).length - removed.length,
    coordinatorSessionUuids: current?.coordinatorSessionUuids ?? [ACTOR.sessionUuid],
    preparationClaimRoleIds: current?.preparationClaimRoleIds ?? [],
  };
  const expectedPolicyRevision = current?.revision ?? null;
  const request = { projectId: PROJECT, operation: 'role_policy_update', actor: ACTOR,
    expectedPolicyRevision, input: { upsert, remove, coordinatorSessionUuids: header.coordinatorSessionUuids } };
  const requestCanonical = JSON.stringify(request);
  const eventSeq = view.ledger.seq + 1;
  return {
    expectedLedger: view.ledger, expectedPolicyRevision, readGuards: [],
    policyChanges: { header, upsert, remove },
    event: {
      seq: eventSeq, id: 'event-' + requestId, projectId: PROJECT, taskId: null, subjectKind: 'role_policy',
      action: 'role_policy_update', at: AT, actor: ACTOR,
      beforeRevision: expectedPolicyRevision, afterRevision: header.revision,
      details: { requestId, changedRoleIds: upsert.map(item => item.id), removedRoleIds: removed },
    },
    receipt: {
      requestId, digest: hash(requestCanonical), operation: 'role_policy_update', at: AT, requestCanonical,
      result: { projectId: PROJECT, header, changed: upsert, removed, eventSeq, requestId },
    },
  };
}

function taskCommand(client, requestId, id) {
  const view = client.call('snapshot', { projection: 'selected', fullTaskIds: [id] });
  const task = {
    id, projectId: PROJECT, revision: 1, state: 'open', priority: 2, title: 'Lease-guarded task',
    acceptance: { type: 'manual', description: 'Keep the original task receipt.' },
    source: 'fixture://policy-lease', role: null, resource: null, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [], run: null, runHistory: [],
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    blocker: null, nextAction: '', createdAt: AT, updatedAt: AT,
  };
  const requestCanonical = JSON.stringify({
    projectId: PROJECT, operation: 'create', targetId: null, actor: ACTOR,
    expectedRevision: null, assignmentId: null, input: { id, title: task.title },
  });
  const eventSeq = view.ledger.seq + 1;
  return {
    expectedLedger: view.ledger, expectedPolicyRevision: view.rolePolicy.header?.revision ?? null,
    target: { id, expectedNativeRevision: null, task }, readGuards: [], resourceChanges: [],
    event: { seq: eventSeq, id: 'event-' + requestId, projectId: PROJECT, taskId: id, action: 'create', at: AT, actor: ACTOR,
      beforeRevision: 0, afterRevision: 1, details: { requestId } },
    receipt: { requestId, digest: hash(requestCanonical), operation: 'create', at: AT, requestCanonical,
      result: { task, eventSeq, requestId } },
  };
}

function physicalFacts(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      meta: db.prepare('SELECT key,value FROM meta ORDER BY key').all(),
      roles: db.prepare('SELECT role_id,json FROM role_policy_roles ORDER BY role_id').all(),
      tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
      events: db.prepare('SELECT * FROM events ORDER BY seq').all(),
      receipts: db.prepare('SELECT * FROM receipts ORDER BY request_id').all(),
    };
  } finally { db.close(); }
}

test('SQLite role-policy commits honor a live lease while absent and null guards preserve coordinator writes', t => {
  const f = fixture(t);
  const first = policyCommand(f.client, 'policy-live', { upsert: [role('keeper')] });
  const canonical = first.receipt.requestCanonical;
  const saved = f.client.call('commitRolePolicy', { ...first, validUntilMs: 1001 });
  assert.deepEqual(saved.result.target, { kind: 'role_policy', id: PROJECT });
  assert.equal(saved.result.revision, first.policyChanges.header.revision);
  assert.deepEqual(saved.result.result, { policyRevision: 1, roleCount: 1, changedCount: 1, removedCount: 0 });
  assert.equal(saved.replayed, false);
  assert.equal(saved.receipt.digest, hash(canonical));
  assert.equal(Object.hasOwn(saved.receipt, 'request'), false);
  assert.equal(Object.hasOwn(JSON.parse(canonical), 'validUntilMs'), false);
  assert.equal(Object.hasOwn(saved.result, 'validUntilMs'), false);
  assert.deepEqual(f.open({ readOnly: true }).call('getRolePolicy'),
    { projectId: PROJECT, header: first.policyChanges.header, roles: [role('keeper')] });

  f.setClock(1001);
  const second = policyCommand(f.client, 'policy-without-guard', { upsert: [role('chief')] });
  f.client.call('commitRolePolicy', second);
  const third = policyCommand(f.client, 'policy-null-guard', { remove: ['keeper'] });
  f.client.call('commitRolePolicy', { ...third, validUntilMs: null });
  const view = f.open({ readOnly: true }).call('export');
  assert.equal(view.ledger.seq, 3);
  assert.equal(view.rolePolicy.header.revision, 3);
  assert.deepEqual(view.rolePolicy.roles, [role('chief')]);
  assert.deepEqual(view.events, [first.event, second.event, third.event]);
  assert.equal(view.receipts.length, 3);
  const row = physicalFacts(f.options.dbPath).receipts.find(row => row.request_id === first.receipt.requestId);
  assert.equal(row.digest, hash(canonical));
  assert.equal(row.expires_ms, Date.parse(AT) + 24 * 60 * 60 * 1000);
  assert.equal(row.json, JSON.stringify(saved.result));
  assert.equal(Object.hasOwn(row, 'request_canonical'), false);
});

test('SQLite role-policy lease expiry before mutation leaves policy, task, event and receipt bytes unchanged', t => {
  const f = fixture(t);
  f.client.call('commitRolePolicy', policyCommand(f.client, 'existing-policy', { upsert: [role('keeper')] }));
  const command = policyCommand(f.client, 'policy-expired', { remove: ['keeper'] });
  const before = physicalFacts(f.options.dbPath);
  const document = f.open({ readOnly: true }).call('export');
  assert.throws(() => f.client.call('commitRolePolicy', { ...command, validUntilMs: 1000 }),
    code('ASSIGNMENT_EXPIRED'));
  assert.throws(() => f.client.call('commitRolePolicy', { ...command, validUntilMs: 0 }),
    code('ASSIGNMENT_EXPIRED'));
  assert.deepEqual(physicalFacts(f.options.dbPath), before);
  const reader = f.open({ readOnly: true });
  assert.deepEqual(reader.call('export'), document);
  assert.equal(reader.call('getRequest', { requestId: command.receipt.requestId }).receipt, null);
});

test('SQLite role-policy expiry after real nested writes rolls back the complete outer transaction', t => {
  const f = fixture(t);
  f.client.call('commitRolePolicy', policyCommand(f.client, 'before-rollback', { upsert: [role('keeper')] }));
  const before = physicalFacts(f.options.dbPath);
  const document = f.open({ readOnly: true }).call('export');
  const first = policyCommand(f.client, 'staged-one', { upsert: [role('chief')] });
  let callbackCalls = 0;
  let writesObserved = 0;
  assert.throws(() => f.client.transaction(() => {
    callbackCalls++;
    const saved = f.client.call('commitRolePolicy', { ...first, validUntilMs: 1500 });
    assert.equal(saved.replayed, false);
    const second = policyCommand(f.client, 'staged-two', { remove: ['keeper'] });
    f.client.call('commitRolePolicy', { ...second, validUntilMs: 2000 });
    const staged = f.client.call('export');
    assert.equal(staged.ledger.seq, document.ledger.seq + 2);
    assert.equal(staged.rolePolicy.header.revision, document.rolePolicy.header.revision + 2);
    assert.deepEqual(staged.rolePolicy.roles, [role('chief')]);
    assert.equal(staged.events.length, document.events.length + 2);
    assert.equal(staged.receipts.length, document.receipts.length + 2);
    assert.deepEqual(f.client.call('getRequest', { requestId: 'staged-one' }).receipt.result, saved.result);
    writesObserved++;
    f.setClock(1500); // The later nested deadline cannot renew the first admitted lease.
    return saved;
  }), code('ASSIGNMENT_EXPIRED'));
  assert.equal(callbackCalls, 1);
  assert.equal(writesObserved, 1, 'actual policy/event/receipt writes were visible before the final fence');
  assert.deepEqual(physicalFacts(f.options.dbPath), before);
  const reader = f.open({ readOnly: true });
  assert.deepEqual(reader.call('export'), document);
  for (const requestId of ['staged-one', 'staged-two']) {
    assert.equal(reader.call('getRequest', { requestId }).receipt, null);
  }
});

test('SQLite task and policy commits reject every malformed supplied lease deadline without effects', t => {
  const f = fixture(t);
  const policy = policyCommand(f.client, 'invalid-policy', { upsert: [role('keeper')] });
  const task = taskCommand(f.client, 'invalid-task', 'task-one');
  const before = physicalFacts(f.options.dbPath);
  const invalid = [NaN, Infinity, -Infinity, '1500', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, false, {}, 1500n];
  for (const [op, command] of [['commitRolePolicy', policy], ['commit', task]]) {
    for (const validUntilMs of invalid) {
      assert.throws(() => f.client.call(op, { ...command, validUntilMs }),
        cause => cause?.code === 'INVALID_INPUT' && cause?.details?.field === 'validUntilMs',
        op + ' must reject ' + String(validUntilMs));
      assert.deepEqual(physicalFacts(f.options.dbPath), before);
    }
  }
  const reader = f.open({ readOnly: true });
  assert.equal(reader.call('getRequest', { requestId: policy.receipt.requestId }).receipt, null);
  assert.equal(reader.call('getRequest', { requestId: task.receipt.requestId }).receipt, null);
  assert.deepEqual(reader.call('getRolePolicy'), { projectId: PROJECT, header: null, roles: [] });
  assert.equal(reader.call('snapshot').tasks.length, 0);
});

test('SQLite saved task and policy receipts replay before expired or invalid fresh lease guards', t => {
  const f = fixture(t);
  const policy = policyCommand(f.client, 'saved-policy', { upsert: [role('keeper')] });
  const policySaved = f.client.call('commitRolePolicy', { ...policy, validUntilMs: 1500 });
  const task = taskCommand(f.client, 'saved-task', 'task-one');
  const taskSaved = f.client.call('commit', { ...task, validUntilMs: 1500 });
  const before = physicalFacts(f.options.dbPath);
  f.setClock(2000);
  for (const [op, command, saved] of [
    ['commitRolePolicy', policy, policySaved], ['commit', task, taskSaved],
  ]) {
    for (const validUntilMs of [1500, NaN, Infinity, 'not-a-deadline', -1, 1500n]) {
      assert.deepEqual(f.client.call(op, { ...command, validUntilMs }),
        { result: saved.result, replayed: true, receipt: saved.receipt });
    }
    const different = structuredClone(command);
    different.receipt.requestCanonical += ' ';
    different.receipt.digest = hash(different.receipt.requestCanonical);
    assert.throws(() => f.client.call(op, { ...different, validUntilMs: NaN }), code('REQUEST_ID_CONFLICT'));
  }
  assert.deepEqual(physicalFacts(f.options.dbPath), before);
  const reader = f.open({ readOnly: true });
  assert.equal(reader.call('export').ledger.seq, 2);
  assert.equal(reader.call('events').events.length, 2);
  assert.deepEqual(reader.call('getRequest', { requestId: policy.receipt.requestId }).receipt, policySaved.receipt);
  assert.deepEqual(reader.call('getRequest', { requestId: task.receipt.requestId }).receipt, taskSaved.receipt);
});
