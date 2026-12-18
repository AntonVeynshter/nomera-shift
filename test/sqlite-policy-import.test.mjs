import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createExecutionContext } from '../src/execution-context.mjs';
import { normalizeRolePolicyDelta } from '../src/role-policy.mjs';
import { importStore } from '../src/sqlite-import.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const V1 = 'shift.sqlite-export.v1';
const V2 = 'shift.sqlite-export.v2';
const legacy = JSON.parse(readFileSync(new URL('./fixtures/beads-export-v1.json', import.meta.url), 'utf8'));
const PROJECT = legacy.projectId;
const ACTOR = structuredClone(legacy.receipts[0].request.actor);
const OTHER = '11111111-2222-4333-8444-555555555555';
const ROLE_A = 'policy-\uD800\uDC00', ROLE_B = 'policy-\uFFFD';
const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');
const clone = value => structuredClone(value);
const code = expected => error => error?.code === expected;
const by = key => (left, right) => key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;
const ordered = document => ({
  ...document,
  tasks: [...document.tasks].sort(by(row => row.task.id)),
  resources: [...document.resources].sort(by(row => row.resourceId)),
  receipts: [...document.receipts].sort(by(row => row.requestId)),
  ...(document.rolePolicy ? {
    rolePolicy: { ...document.rolePolicy, roles: [...document.rolePolicy.roles].sort(by(row => row.id)) },
  } : {}),
});

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-policy-import-'));
  const clients = [];
  t.after(() => {
    for (const client of clients.reverse()) client.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory, dbPath: join(directory, 'coordination.sqlite'),
    keep(client) { clients.push(client); return client; },
  };
}

function emptyV2() {
  return {
    format: V2, projectId: PROJECT, ledger: { seq: 0, nativeRevision: '1' },
    tasks: [], resources: [], events: [], receipts: [],
    rolePolicy: { projectId: PROJECT, header: null, roles: [] },
  };
}

// Build a portable history without executing a backend or synthesizing a task
// for configuration. The original input delta remains in the canonical request.
function appendPolicy(data, input, requestId) {
  const prior = data.rolePolicy.header;
  const delta = normalizeRolePolicyDelta(input);
  const roles = new Map(data.rolePolicy.roles.map(role => [role.id, role]));
  const removed = delta.remove.filter(id => roles.has(id));
  for (const role of delta.upsert) roles.set(role.id, clone(role));
  for (const id of removed) roles.delete(id);
  const header = {
    revision: (prior?.revision ?? 0) + 1, roleCount: roles.size,
    coordinatorSessionUuids: delta.coordinatorSessionUuids ?? prior?.coordinatorSessionUuids ?? [],
    preparationClaimRoleIds: delta.preparationClaimRoleIds ?? prior?.preparationClaimRoleIds ?? [],
  };
  const seq = data.events.length + 1;
  const at = data.events.at(-1)?.at ?? '2026-12-10T15:25:00.000Z';
  const request = {
    projectId: PROJECT, operation: 'role_policy_update', actor: clone(ACTOR),
    expectedPolicyRevision: prior?.revision ?? null, input: clone(input),
  };
  const requestCanonical = canonicalJSON(request);
  const result = {
    projectId: PROJECT, header: clone(header), changed: clone(delta.upsert),
    removed, eventSeq: seq, requestId,
  };
  data.events.push({
    id: randomUUID(), seq, projectId: PROJECT, subjectKind: 'role_policy', taskId: null,
    action: 'role_policy_update', beforeRevision: prior?.revision ?? null, afterRevision: header.revision,
    at, actor: clone(ACTOR), details: {
      requestId, changedRoleIds: delta.upsert.map(role => role.id), removedRoleIds: [...removed],
    },
  });
  data.receipts.push({
    requestId, digest: hash(requestCanonical), operation: 'role_policy_update', at,
    request, requestCanonical, result,
  });
  data.rolePolicy = { projectId: PROJECT, header, roles: [...roles.values()] };
  data.ledger = { seq, nativeRevision: String(seq + 1) };
}

function mixedV2() {
  const data = emptyV2();
  data.tasks = clone(legacy.tasks);
  data.resources = clone(legacy.resources);
  const receipts = new Map(legacy.receipts.map(receipt => [receipt.requestId, receipt]));
  for (const [index, original] of legacy.events.entries()) {
    const event = clone(original), receipt = clone(receipts.get(event.details.requestId));
    event.seq = data.events.length + 1;
    receipt.result.eventSeq = event.seq;
    data.events.push(event);
    data.receipts.push(receipt);
    if (index === 1) appendPolicy(data, {
      upsert: [{ id: ROLE_A, title: 'First role', capacity: 2 }, { id: ROLE_B, title: 'Second role' }],
      coordinatorSessionUuids: [ACTOR.sessionUuid], preparationClaimRoleIds: [ROLE_A],
    }, 'policy-first');
  }
  appendPolicy(data, {
    upsert: [{ id: ROLE_B, title: 'Second role changed', capacity: 3 }],
    remove: [ROLE_A, 'never-present'],
    coordinatorSessionUuids: [OTHER], preparationClaimRoleIds: [],
  }, 'policy-second');
  return data;
}

function editRequest(data, requestId, change) {
  const receipt = data.receipts.find(item => item.requestId === requestId);
  change(receipt.request);
  receipt.requestCanonical = canonicalJSON(receipt.request);
  receipt.digest = hash(receipt.requestCanonical);
}

// Hold the original import just inside the live reply window, regardless of
// the machine's clock. Preserve original evidence independently of the reply.
function importOptions(f, data) {
  const last = data.events.at(-1)?.at ?? '2026-12-10T15:25:00.000Z';
  return { dbPath: f.dbPath, projectId: PROJECT, now: () => Date.parse(last) + 1000 };
}

function expectedCurrent(data) {
  const receipts = [], requestEvents = [];
  for (const { seq: eventSeq, details } of data.events) {
    const { requestId } = details;
    const { digest, operation, at, request, result: old } = data.receipts.find(item => item.requestId === requestId);
    assert.equal(old.eventSeq, eventSeq);
    const actorId = request.actor.sessionUuid;
    requestEvents.push({ requestId, digest, operation, actorId, at, eventSeq });
    const { task, header } = old;
    const policy = operation === 'role_policy_update';
    const target = policy ? { kind: 'role_policy', id: PROJECT } : { kind: 'task', id: task.id };
    const revision = policy ? header.revision : task.revision;
    const result = policy ? {
      policyRevision: revision, roleCount: header.roleCount, changedCount: old.changed.length, removedCount: old.removed.length,
    } : { state: task.state };
    if (operation === 'claim') Object.assign(result, {
      assignmentId: task.assignment.id, assignmentGeneration: task.assignment.generation, expiresAt: task.assignment.expiresAt,
    });
    if (operation === 'comment') result.commentId = details.commentId;
    if (operation === 'wait' || operation === 'resume') result.runId = task.run.runId;
    receipts.push({ requestId, digest, operation, actorId, projectId: PROJECT, target, at,
      expiresAt: new Date(Date.parse(at) + 86400000).toISOString(), revision, eventSeq, result });
  }
  const tasks = clone(data.tasks);
  for (const { task } of tasks) if (task.assignment) task.assignment.renewalNumber = 0;
  return { ...data, format: 'shift.sqlite-export.v5', tasks, requestEvents, receipts,
    rolePolicy: data.rolePolicy ?? { projectId: PROJECT, header: null, roles: [] } };
}

test('portable v1 import retains its exact marker and remains policy unknown after schema7', t => {
  const f = fixture(t), input = clone(legacy), before = clone(input);
  const options = importOptions(f, input), client = f.keep(createSqliteClient(options));
  assert.deepEqual(importStore({ ...options, client, data: input }), { projectId: PROJECT, imported: true });
  assert.deepEqual(client.call('getRolePolicy'), { projectId: PROJECT, header: null, roles: [] });
  const exported = client.call('export');
  assert.deepEqual(ordered(exported), ordered(expectedCurrent(before)));
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='importDigest'").get().value,
      hash(JSON.stringify(legacy)), 'No format upgrade or policy field may change an existing v1 marker.');
  } finally { db.close(); }
  assert.deepEqual(importStore({ ...options, client, data: input }), { projectId: PROJECT, imported: false });
  assert.deepEqual(client.call('export'), exported);
  assert.deepEqual(input, before);
});

test('portable v2 preserves interleaved task and policy history with original receipt-first replay', t => {
  const f = fixture(t), data = mixedV2();
  data.events[0].subjectKind = 'task'; // Explicit task and absent legacy discriminator both remain exact.
  const before = clone(data), expected = expectedCurrent(before);
  const options = importOptions(f, data), client = f.keep(createSqliteClient(options));
  assert.deepEqual(importStore({ ...options, client, data }), { projectId: PROJECT, imported: true });
  assert.deepEqual(ordered(client.call('export')), ordered(expected));
  assert.deepEqual(client.call('getRolePolicy'), data.rolePolicy);
  assert.deepEqual(importStore({ ...options, client, data }), { projectId: PROJECT, imported: false });

  const store = f.keep(openStore({ ...options, initialize: false,
    authorize() { assert.fail('Imported receipt replay must not authorize a new mutation.'); },
  }));
  const policy = data.receipts.find(receipt => receipt.requestId === 'policy-first');
  assert.ok(!data.rolePolicy.header.coordinatorSessionUuids.includes(policy.request.actor.sessionUuid));
  const replay = store.updateRolePolicy(policy.request.input, {
    actor: policy.request.actor, requestId: policy.requestId,
    expectedPolicyRevision: policy.request.expectedPolicyRevision,
  }, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, expected.receipts.find(row => row.requestId === policy.requestId));
  assert.equal(replay.result.revision, 1, 'Historical revision 1 survives replacement by revision 2.');

  const task = data.receipts.find(receipt => receipt.operation === 'comment');
  const taskReplay = store.commentTask(task.request.targetId, task.request.input, {
    actor: task.request.actor, requestId: task.requestId,
    expectedRevision: task.request.expectedRevision, assignmentId: task.request.assignmentId,
  }, { includeOutcome: true });
  assert.equal(taskReplay.replayed, true);
  assert.deepEqual(taskReplay.result, expected.receipts.find(row => row.requestId === task.requestId));
  assert.deepEqual(ordered(client.call('export')), ordered(expected), 'Replay adds no event, receipt or policy change.');
  assert.deepEqual(data, before);
});

test('portable v2 normalization preserves request bytes, receipt order and the caller-owned context', t => {
  const input = mixedV2();
  input.receipts.reverse();
  const canonical = new Map(input.receipts.map(receipt => [receipt.requestId, receipt.requestCanonical]));
  for (const receipt of input.receipts) {
    delete receipt.requestCanonical;
    receipt.request = Object.fromEntries(Object.entries(receipt.request).reverse());
  }
  const original = clone(input);
  let clock = 0, calls = 0, closes = 0;
  const operationContext = createExecutionContext({ deadlineMs: 1000 }, { now: () => clock });
  clock = 80;
  const client = {
    call(operation, { data }, options) {
      calls++;
      assert.equal(operation, 'import');
      assert.equal(options.operationContext, operationContext);
      assert.notEqual(data, input);
      assert.notEqual(data.rolePolicy, input.rolePolicy);
      assert.deepEqual(data, {
        ...input, receipts: input.receipts.map(receipt => ({
          ...receipt, requestCanonical: canonical.get(receipt.requestId),
        })),
      });
      clock = 1000; // A confirmed return is not erased by a new post-result budget check.
      return { projectId: PROJECT, imported: true };
    },
    close() { closes++; },
  };
  assert.deepEqual(importStore({ projectId: PROJECT, data: input, client, operationContext }),
    { projectId: PROJECT, imported: true });
  assert.equal(calls, 1);
  assert.equal(closes, 0);
  assert.deepEqual(input, original);
});

test('portable v2 complete catalogue may exceed a single 1000-role update batch', () => {
  const data = emptyV2();
  appendPolicy(data, { upsert: Array.from({ length: 1000 }, (_, i) => ({ id: 'role-' + i })) }, 'batch-one');
  appendPolicy(data, { upsert: [{ id: 'role-1000' }] }, 'batch-two');
  let calls = 0;
  const client = { call(operation, { data: received }) {
    calls++;
    assert.equal(operation, 'import');
    assert.equal(received.rolePolicy.roles.length, 1001);
    assert.equal(received.rolePolicy.header.roleCount, 1001);
    assert.equal(received.rolePolicy.header.revision, 2);
    assert.deepEqual(received, data);
    return { projectId: PROJECT, imported: true };
  } };
  assert.deepEqual(importStore({ projectId: PROJECT, data, client }), { projectId: PROJECT, imported: true });
  assert.equal(calls, 1);
});

test('portable v2 distinguishes unknown policy from an explicitly emptied catalogue', async t => {
  for (const state of ['unknown', 'initialized-empty', 'removed-last-role']) {
    await t.test(state, t => {
      const f = fixture(t), data = emptyV2();
      if (state === 'initialized-empty') appendPolicy(data, {}, 'empty-init');
      if (state === 'removed-last-role') {
        appendPolicy(data, { upsert: [{ id: 'last-role' }] }, 'last-role-add');
        appendPolicy(data, { remove: ['last-role', 'already-absent'] }, 'last-role-remove');
      }
      const options = importOptions(f, data), client = f.keep(createSqliteClient(options));
      assert.deepEqual(importStore({ ...options, client, data }), { projectId: PROJECT, imported: true });
      assert.deepEqual(client.call('getRolePolicy'), data.rolePolicy);
      assert.deepEqual(ordered(client.call('export')), ordered(expectedCurrent(data)));
      assert.equal(data.rolePolicy.roles.length, 0);
      assert.equal(data.rolePolicy.header?.revision ?? null,
        state === 'unknown' ? null : state === 'initialized-empty' ? 1 : 2);
    });
  }
});

test('portable v2 rejects an unpaired policy identifier without substituting U+FFFD or creating a destination', t => {
  const f = fixture(t), data = emptyV2();
  appendPolicy(data, { upsert: [{ id: 'policy-\uD800' }, { id: ROLE_B }] }, 'bad-role');
  const before = clone(data);
  assert.throws(() => importStore({ dbPath: f.dbPath, projectId: PROJECT, data }), error =>
    error.code === 'LEGACY_EXPORT_INVALID' && Boolean(error.details?.field));
  assert.deepEqual(data, before);
  assert.deepEqual(readdirSync(f.directory), []);
});

test('portable policy history rejects mixed, incomplete or changed documents before destination effects', async t => {
  const first = data => data.receipts.find(receipt => receipt.requestId === 'policy-first');
  const second = data => data.receipts.find(receipt => receipt.requestId === 'policy-second');
  const policyEvent = data => data.events.find(event => event.subjectKind === 'role_policy');
  const cases = [
    ['missing v2 policy', data => { delete data.rolePolicy; }],
    ['v1 carries policy', data => { data.format = V1; }],
    ['v1 hides policy events', data => { data.format = V1; delete data.rolePolicy; }],
    ['unknown header retains rows', data => { data.rolePolicy.header = null; }],
    ['header count mismatch', data => { data.rolePolicy.header.roleCount++; }],
    ['duplicate role', data => { data.rolePolicy.roles.push(clone(data.rolePolicy.roles[0])); data.rolePolicy.header.roleCount++; }],
    ['changed final role', data => { data.rolePolicy.roles[0].capacity++; }],
    ['wrong final revision', data => { data.rolePolicy.header.revision++; }],
    ['wrong policy project', data => { data.rolePolicy.projectId = 'other-project'; }],
    ['unknown event kind', data => { policyEvent(data).subjectKind = 'other'; }],
    ['policy has task identity', data => { policyEvent(data).taskId = data.tasks[0].task.id; }],
    ['task claims policy subject', data => { data.events[0].subjectKind = 'role_policy'; data.events[0].taskId = null; }],
    ['wrong expected revision', data => { editRequest(data, 'policy-first', request => { request.expectedPolicyRevision = 1; }); }],
    ['missing expected revision', data => { editRequest(data, 'policy-first', request => { delete request.expectedPolicyRevision; }); }],
    ['wrong original actor', data => { editRequest(data, 'policy-first', request => { request.actor.sessionUuid = OTHER; }); }],
    ['invented task fence', data => { editRequest(data, 'policy-first', request => { request.assignmentId = null; }); }],
    ['wrong event before revision', data => { policyEvent(data).beforeRevision = 1; }],
    ['wrong changed identities', data => { policyEvent(data).details.changedRoleIds = []; }],
    ['removed ID was not present', data => {
      second(data).result.removed.push('never-present');
      data.events.at(-1).details.removedRoleIds.push('never-present');
    }],
    ['wrong result project', data => { first(data).result.projectId = 'other-project'; }],
    ['wrong receipt digest', data => { first(data).digest = '0'.repeat(64); }],
    ['duplicate request identity', data => { first(data).requestId = data.receipts[0].requestId; }],
    ['missing policy receipt', data => { data.receipts = data.receipts.filter(receipt => receipt.requestId !== 'policy-first'); },
      'LEGACY_EXPORT_INCOMPLETE'],
    ['missing policy event', data => { data.events = data.events.filter(event => event.details.requestId !== 'policy-first'); },
      'LEGACY_EXPORT_INCOMPLETE'],
  ];
  for (const [name, change, expected = 'LEGACY_EXPORT_INVALID'] of cases) {
    await t.test(name, t => {
      const f = fixture(t), data = mixedV2();
      change(data);
      const before = clone(data);
      assert.throws(() => importStore({ dbPath: f.dbPath, projectId: PROJECT, data }), code(expected));
      assert.deepEqual(readdirSync(f.directory), [], 'Refusal creates neither the DB nor its sidecars.');
      assert.deepEqual(data, before);
    });
  }
});

test('portable v2 validation shares the original budget before creating a destination', t => {
  const f = fixture(t), data = mixedV2();
  let checks = 0;
  const operationContext = { remainingMs() { return ++checks < 6 ? 100 : 0; } };
  assert.throws(() => importStore({ dbPath: f.dbPath, projectId: PROJECT, data, operationContext }),
    code('RUN_DEADLINE_EXCEEDED'));
  assert.ok(checks >= 6);
  assert.deepEqual(readdirSync(f.directory), []);
});
