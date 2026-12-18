import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../src/canonical-json.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { prepareGrowthImport } from '../src/sqlite-growth-import.mjs';
import { importStore } from '../src/sqlite-import.mjs';
import { PROJECT_OWNER_SIGNATURE_DOMAIN, PROJECT_OWNER_SIGNATURE_VERSION } from '../src/project-owner.mjs';

const PROJECT = 'owner-native-fixture';
const OWNER = '11111111-1111-4111-8111-111111111111';
const ACTOR = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Owner storage fixture', role: null };
const AT = '2026-12-13T00:00:00.000Z';
const NOW = Date.parse(AT) + 1000;
const clone = value => structuredClone(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const code = value => error => error?.code === value;
const role = id => ({ id, title: id, criticality: 'normal', scope: 'project', resource: null, capacity: 1 });

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-owner-native-'));
  const clients = [];
  const dbPath = join(directory, 'authority.sqlite');
  t.after(() => {
    const failures = [];
    for (const client of clients.reverse()) {
      try { client.close(); } catch (error) { failures.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned owner-storage fixtures did not close and clean.');
  });
  return {
    directory, dbPath,
    open(options = {}) {
      const client = createSqliteClient({ dbPath, projectId: PROJECT, now: () => NOW, ...options });
      clients.push(client);
      return client;
    },
  };
}

function storedOwner() {
  const oldKey = generateKeyPairSync('ed25519');
  const currentKey = generateKeyPairSync('ed25519');
  const publicKey = currentKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  function grant(grantId, key, ownerBindingRevision, notBeforeMs, expiresAtMs, status = 'active') {
    const intent = {
      projectId: PROJECT, actor: clone(ACTOR), requestId: 'delegated-' + grantId,
      operation: 'role_policy_update', expectedPolicyRevision: 1,
      operands: { upsert: [], remove: [] },
    };
    const payload = {
      domain: PROJECT_OWNER_SIGNATURE_DOMAIN, version: PROJECT_OWNER_SIGNATURE_VERSION, kind: 'grant',
      notBeforeMs, expiresAtMs, projectId: PROJECT, ownerId: OWNER, ownerBindingRevision,
      grantId, granteeId: ACTOR.sessionUuid, operations: [intent],
    };
    return {
      projectId: PROJECT, grantId, revision: 1, status,
      proof: { payload, signature: sign(null, Buffer.from(canonicalJson(payload), 'utf8'), key.privateKey).toString('base64url') },
    };
  }
  return {
    version: 1,
    binding: { projectId: PROJECT, ownerId: OWNER, publicKey, revision: 2, status: 'active' },
    grants: [
      grant('expired-old-key', oldKey, 1, NOW - 20000, NOW - 10000),
      grant('future-current-key', currentKey, 2, NOW + 10000, NOW + 20000),
      grant('revoked-current-key', currentKey, 2, NOW - 10000, NOW + 20000, 'revoked'),
    ],
  };
}

// These are trusted prepared native inputs, following the existing engine test
// contract. They neither register a live owner nor replace Store authorization.
function preparedPolicy(client, requestId, change = {}) {
  const upsert = clone(change.upsert ?? []), remove = [...(change.remove ?? [])];
  const ids = [...upsert.map(value => value.id), ...remove];
  const view = client.call('snapshot', { projection: 'selected', roleIds: ids });
  const previous = view.rolePolicy.header;
  const present = new Set(view.rolePolicy.roles.map(value => value.id));
  const removed = remove.filter(id => present.has(id));
  const header = {
    revision: (previous?.revision ?? 0) + 1,
    roleCount: (previous?.roleCount ?? 0) + upsert.filter(value => !present.has(value.id)).length - removed.length,
    coordinatorSessionUuids: [...(previous?.coordinatorSessionUuids ?? [ACTOR.sessionUuid])],
    preparationClaimRoleIds: [...(previous?.preparationClaimRoleIds ?? [])],
  };
  if (Object.hasOwn(change, 'owner')) header.projectOwner = clone(change.owner);
  else if (!change.omitOwner && previous && Object.hasOwn(previous, 'projectOwner')) {
    header.projectOwner = clone(previous.projectOwner);
  }
  const expectedPolicyRevision = previous?.revision ?? null;
  const request = {
    projectId: PROJECT, operation: 'role_policy_update', actor: clone(ACTOR), expectedPolicyRevision,
    input: { upsert, remove, coordinatorSessionUuids: header.coordinatorSessionUuids },
  };
  const requestCanonical = canonicalJson(request);
  const eventSeq = view.ledger.seq + 1;
  return {
    expectedLedger: clone(view.ledger), expectedPolicyRevision, readGuards: [],
    policyChanges: { header, upsert, remove },
    event: {
      seq: eventSeq, id: randomUUID(), projectId: PROJECT, subjectKind: 'role_policy', taskId: null,
      action: 'role_policy_update', at: AT, actor: clone(ACTOR),
      beforeRevision: expectedPolicyRevision, afterRevision: header.revision,
      details: { requestId, changedRoleIds: upsert.map(value => value.id), removedRoleIds: removed },
    },
    receipt: {
      requestId, digest: hash(requestCanonical), operation: 'role_policy_update', at: AT, requestCanonical,
      result: { projectId: PROJECT, header: clone(header), changed: clone(upsert), removed, eventSeq, requestId },
    },
  };
}

function physicalState(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      meta: db.prepare('SELECT key,value FROM meta ORDER BY key').all(),
      roles: db.prepare('SELECT role_id,json FROM role_policy_roles ORDER BY role_id').all(),
      tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
      resources: db.prepare('SELECT * FROM resources ORDER BY id').all(),
      events: db.prepare('SELECT * FROM events ORDER BY seq').all(),
      receipts: db.prepare('SELECT * FROM receipts ORDER BY request_id').all(),
      comments: db.prepare('SELECT * FROM task_comments ORDER BY task_id,ordinal').all(),
      runHistory: db.prepare('SELECT * FROM task_run_history ORDER BY task_id,ordinal').all(),
    };
  } finally { db.close(); }
}

test('native owner state preserves optional absence and historical grants through reads, updates and reopen', t => {
  const f = fixture(t), client = f.open();
  client.call('init');
  assert.equal(client.call('getRolePolicy', { roleIds: [] }).header, null);
  client.call('commitRolePolicy', preparedPolicy(client, 'four-field-header'));
  const legacy = client.call('getRolePolicy', { roleIds: [] }).header;
  assert.equal(Object.hasOwn(legacy, 'projectOwner'), false);
  assert.equal(Object.hasOwn(client.call('export').rolePolicy.header, 'projectOwner'), false);

  // Explicit structural null is tested only before any owner is configured.
  client.call('commitRolePolicy', preparedPolicy(client, 'explicit-unconfigured', { owner: null }));
  const empty = client.call('getRolePolicy', { roleIds: [] }).header;
  assert.equal(Object.hasOwn(empty, 'projectOwner'), true);
  assert.equal(empty.projectOwner, null);

  const owner = storedOwner(), original = clone(owner);
  client.call('commitRolePolicy', preparedPolicy(client, 'configured-owner', {
    owner, upsert: [role('first-role')],
  }));
  assert.deepEqual(owner, original, 'Native normalization must not mutate the caller fixture.');
  assert.deepEqual(client.call('snapshot', { projection: 'selected', roleIds: [] }).rolePolicy, {
    projectId: PROJECT, header: client.call('getRolePolicy', { roleIds: [] }).header, roles: [],
  });
  assert.deepEqual(client.call('getRolePolicy', { roleIds: [] }).header.projectOwner, original);
  client.call('commitRolePolicy', preparedPolicy(client, 'ordinary-policy-update', {
    upsert: [role('second-role')],
  }));
  const exported = client.call('export');
  assert.equal(exported.format, 'shift.sqlite-export.v5');
  assert.deepEqual(exported.rolePolicy.header.projectOwner, original);
  assert.deepEqual(exported.rolePolicy.roles, [role('first-role'), role('second-role')]);
  for (const receipt of exported.receipts) {
    assert.ok(Buffer.byteLength(JSON.stringify(receipt), 'utf8') <= 2048, 'Owner state must not inflate short receipts.');
  }
  const bytes = canonicalJson(exported);
  client.close();
  const reopened = f.open({ readOnly: true });
  assert.deepEqual(reopened.call('getRolePolicy', { roleIds: [] }).header.projectOwner, original);
  assert.equal(canonicalJson(reopened.call('export')), bytes);
});

test('native configured-owner omission and foreign-project state refuse without partial writes', t => {
  const f = fixture(t), client = f.open();
  client.call('init');
  const owner = storedOwner();
  client.call('commitRolePolicy', preparedPolicy(client, 'initial-owner', { owner, upsert: [role('retained-role')] }));
  const before = physicalState(f.dbPath);
  const omission = preparedPolicy(client, 'omit-owner', { omitOwner: true, upsert: [role('must-not-appear')] });
  assert.throws(() => client.call('commitRolePolicy', omission), error =>
    error?.code === 'NATIVE_STATE_CONFLICT' && error.details?.field === 'rolePolicyHeader.projectOwner');
  assert.deepEqual(physicalState(f.dbPath), before);

  const foreign = clone(owner);
  foreign.binding.projectId = 'another-project';
  const changed = preparedPolicy(client, 'foreign-owner', { owner: foreign, remove: ['retained-role'] });
  assert.throws(() => client.call('commitRolePolicy', changed), error =>
    error?.code === 'NATIVE_STATE_CONFLICT' && error.details?.causeCode === 'PROJECT_OWNER_STATE_INVALID');
  assert.deepEqual(physicalState(f.dbPath), before);
  client.close();
  assert.deepEqual(f.open({ readOnly: true }).call('getRolePolicy', { roleIds: [] }).header.projectOwner, owner);
});

test('native owner changes share the common policy CAS across two real clients', t => {
  const f = fixture(t), first = f.open();
  first.call('init');
  const owner = storedOwner();
  first.call('commitRolePolicy', preparedPolicy(first, 'owner-seed', { owner }));
  const staleOwner = clone(owner);
  staleOwner.binding.status = 'revoked';
  staleOwner.binding.revision++;
  const stale = preparedPolicy(first, 'stale-owner-change', { owner: staleOwner });
  const peer = f.open();
  const peerOwner = clone(owner);
  peerOwner.grants[1].status = 'revoked';
  peerOwner.grants[1].revision++;
  peer.call('commitRolePolicy', preparedPolicy(peer, 'peer-grant-revoke', { owner: peerOwner }));
  const accepted = physicalState(f.dbPath);
  assert.throws(() => first.call('commitRolePolicy', stale), code('ROLE_POLICY_REVISION_CONFLICT'));
  assert.deepEqual(physicalState(f.dbPath), accepted);
  assert.deepEqual(first.call('getRolePolicy', { roleIds: [] }).header.projectOwner, peerOwner);
  assert.equal(first.call('getRequest', { requestId: 'stale-owner-change' }).receipt, null);
});

test('a real policy receipt insertion failure rolls back owner state with the complete transaction', t => {
  const f = fixture(t), client = f.open();
  client.call('init');
  const owner = storedOwner();
  client.call('commitRolePolicy', preparedPolicy(client, 'rollback-seed', { owner, upsert: [role('retained-role')] }));
  const nextOwner = clone(owner);
  nextOwner.binding.status = 'revoked';
  nextOwner.binding.revision++;
  const input = preparedPolicy(client, 'owner-rollback', { owner: nextOwner, remove: ['retained-role'] });
  const before = physicalState(f.dbPath);
  const sentinel = new Error('Owned fixture: failure after the actual owner-change receipt INSERT.');
  const prepare = DatabaseSync.prototype.prepare;
  let inserted = 0;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = Reflect.apply(prepare, this, arguments);
    if (sql.startsWith('INSERT INTO receipts(')) {
      const run = statement.run;
      statement.run = function (...args) {
        const result = Reflect.apply(run, this, args);
        if (args[0] === input.receipt.requestId) { inserted++; throw sentinel; }
        return result;
      };
    }
    return statement;
  };
  try { assert.throws(() => client.call('commitRolePolicy', input), error => error === sentinel); }
  finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(inserted, 1);
  assert.deepEqual(physicalState(f.dbPath), before);
  client.close();
  assert.deepEqual(f.open({ readOnly: true }).call('getRolePolicy', { roleIds: [] }).header.projectOwner, owner);
  assert.deepEqual(physicalState(f.dbPath), before);
});

test('legacy owner headers cannot reach a native destination or a supplied public import client', t => {
  const f = fixture(t), client = f.open();
  client.call('init');
  const originalCommand = preparedPolicy(client, 'legacy-policy', { upsert: [role('legacy-role')] });
  client.call('commitRolePolicy', originalCommand);
  const current = client.call('export');
  const v3 = clone(current);
  v3.format = 'shift.sqlite-export.v3';
  const v2 = clone(current);
  v2.format = 'shift.sqlite-export.v2';
  delete v2.requestEvents;
  v2.receipts = [{ ...clone(originalCommand.receipt), request: JSON.parse(originalCommand.receipt.requestCanonical) }];
  for (const original of [v2, v3]) {
    prepareGrowthImport(original, { projectId: PROJECT, nowUtc: new Date(NOW).toISOString() });
  }
  const variants = [
    ['v2-current', v2, data => { data.rolePolicy.header.projectOwner = null; }],
    ['v2-history', v2, data => { data.receipts[0].result.header.projectOwner = null; }],
    ['v3-current', v3, data => { data.rolePolicy.header.projectOwner = null; }],
  ];
  for (const [name, original, change] of variants) {
    const data = clone(original);
    change(data);
    const frozenInput = clone(data);
    const targetPath = join(f.directory, 'rejected-' + name + '.sqlite');
    const destination = f.open({ dbPath: targetPath });
    assert.throws(() => destination.call('import', { data }), code('LEGACY_EXPORT_INVALID'), name + ' native refusal');
    assert.equal(existsSync(targetPath), false, name + ' must not create a native destination');
    assert.equal(readdirSync(f.directory).some(file => file.startsWith('rejected-' + name)), false);

    let calls = 0;
    const observedClient = {
      call() { calls++; throw new Error('The public importer must reject before invoking the destination.'); },
    };
    assert.throws(() => importStore({ projectId: PROJECT, data, client: observedClient }),
      code('LEGACY_EXPORT_INVALID'), name + ' public preflight');
    assert.equal(calls, 0);
    assert.deepEqual(data, frozenInput);
  }
});

test('owner-bearing v5 exports roundtrip through native and public import with exact retained state and evidence', t => {
  const f = fixture(t), source = f.open();
  source.call('init');
  source.call('commitRolePolicy', preparedPolicy(source, 'roundtrip-legacy-policy', {
    upsert: [role('retained-before-owner')],
  }));
  const owner = storedOwner();
  owner.binding.status = 'revoked';
  owner.binding.revision++;
  const expectedOwner = clone(owner);
  source.call('commitRolePolicy', preparedPolicy(source, 'roundtrip-owner-policy', {
    owner, upsert: [role('retained-with-owner')],
  }));
  const original = source.call('export');
  assert.equal(original.format, 'shift.sqlite-export.v5');
  assert.deepEqual(original.rolePolicy.header.projectOwner, expectedOwner);
  assert.equal(original.events.length, 2);
  assert.equal(original.requestEvents.length, 2);
  assert.equal(original.receipts.length, 2);
  const originalCanonical = canonicalJson(original);
  const originalInputBytes = JSON.stringify(original);
  source.close();
  const retainedSource = physicalState(f.dbPath);

  for (const route of ['native', 'public']) {
    const data = clone(original);
    const suppliedBytes = JSON.stringify(data);
    const dbPath = join(f.directory, 'owner-import-' + route + '.sqlite');
    let target;
    let imported;
    if (route === 'native') {
      target = f.open({ dbPath });
      imported = target.call('import', { data });
    } else {
      // Public import accepts a caller-owned client; keep its receipt clock fixed.
      target = f.open({ dbPath });
      imported = importStore({ dbPath, projectId: PROJECT, data, client: target });
    }
    assert.deepEqual(imported, { projectId: PROJECT, imported: true }, route + ' first confirmed import');
    assert.equal(JSON.stringify(data), suppliedBytes, route + ' preserves every caller input byte');
    const exported = target.call('export');
    assert.deepEqual(exported, original, route + ' preserves the full portable state');
    assert.equal(canonicalJson(exported), originalCanonical, route + ' preserves canonical bytes');
    assert.deepEqual(exported.rolePolicy.header.projectOwner, expectedOwner);
    assert.deepEqual(exported.events, original.events, route + ' preserves original permanent events');
    assert.deepEqual(exported.requestEvents, original.requestEvents, route + ' preserves original request fingerprints');
    assert.deepEqual(exported.receipts, original.receipts, route + ' preserves short receipt identities and bodies');
    for (const receipt of exported.receipts) {
      assert.ok(Buffer.byteLength(JSON.stringify(receipt), 'utf8') <= 2048);
      assert.equal(receipt.actorId, ACTOR.sessionUuid, 'Import cannot replace the executing fixture actor with the owner.');
    }
    assert.equal(physicalState(dbPath).meta.find(row => row.key === 'schemaVersion').value, '7');
    target.close();
    const reopened = f.open({ dbPath, readOnly: true });
    assert.deepEqual(reopened.call('getRolePolicy', { roleIds: [] }).header.projectOwner, expectedOwner);
    assert.equal(canonicalJson(reopened.call('export')), originalCanonical, route + ' survives a real close/reopen');
    reopened.close();
    assert.deepEqual(physicalState(f.dbPath), retainedSource, route + ' leaves the retained original authority unchanged');
  }
  assert.equal(JSON.stringify(original), originalInputBytes);
  assert.deepEqual(owner, expectedOwner);
  const originalReader = f.open({ readOnly: true });
  assert.equal(canonicalJson(originalReader.call('export')), originalCanonical);
  originalReader.close();
  assert.deepEqual(physicalState(f.dbPath), retainedSource);
});
