import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { encodeSqlString, SQL_STRING_CODEC_VERSION } from '../src/sqlite-strings.mjs';
import { exportLegacySqlite } from '../src/sqlite-legacy-export.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const PROJECT = 'sqlite-engine-policy';
const ACTOR = { sessionUuid: 'c2f856ef-017a-4cd4-a603-d6b2c3a3b937', name: 'Policy fixture', role: null };
const AT = new Date().toISOString();
const hash = value => createHash('sha256').update(value).digest('hex');
const code = expected => cause => cause?.code === expected;
const clone = value => structuredClone(value);

function fixture(t, { initialize = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-engine-policy-'));
  const options = { dbPath: join(directory, 'authority.sqlite'), projectId: PROJECT };
  const clients = [];
  function open(more = {}) {
    const client = createSqliteClient({ ...options, ...more });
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
  if (initialize) client.call('init');
  return { directory, options, client, open };
}

function inspect(dbPath, work) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return work(db); } finally { db.close(); }
}

function role(id) {
  return { id, title: id, criticality: 'normal', scope: 'project', resource: null, capacity: 1 };
}

function task(id) {
  return {
    id, projectId: PROJECT, revision: 1, state: 'open', priority: 2, title: 'Preserved task',
    acceptance: { type: 'manual', description: 'Keep this exact historical card.' },
    source: 'fixture://engine-policy', role: null, resource: null, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [], run: null, runHistory: [],
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    blocker: null, nextAction: '', createdAt: AT, updatedAt: AT,
  };
}

// These are trusted prepared engine inputs, not an alternative authorization planner.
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

function taskCommand(client, requestId, id, { guarded = true } = {}) {
  const view = client.call('snapshot', { projection: 'selected', fullTaskIds: [id] });
  const value = task(id);
  const requestCanonical = JSON.stringify({
    projectId: PROJECT, operation: 'create', targetId: null, actor: ACTOR,
    expectedRevision: null, assignmentId: null, input: { id, title: value.title },
  });
  const eventSeq = view.ledger.seq + 1;
  return {
    expectedLedger: view.ledger,
    ...(guarded ? { expectedPolicyRevision: view.rolePolicy.header?.revision ?? null } : {}),
    target: { id, expectedNativeRevision: null, task: value }, readGuards: [], resourceChanges: [],
    event: { seq: eventSeq, id: 'event-' + requestId, projectId: PROJECT, taskId: id, action: 'create', at: AT, actor: ACTOR,
      beforeRevision: 0, afterRevision: 1, details: { requestId } },
    receipt: { requestId, digest: hash(requestCanonical), operation: 'create', at: AT, requestCanonical,
      result: { task: value, eventSeq, requestId } },
  };
}

function physicalFacts(dbPath) {
  return inspect(dbPath, db => ({
    meta: db.prepare("SELECT key,value FROM meta WHERE key NOT IN ('schemaVersion','taskProjectionVersion') ORDER BY key").all(),
    version: db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get().value,
    tasks: db.prepare('SELECT id,native_revision,json,comments_count,run_history_count FROM tasks ORDER BY id').all(),
    events: db.prepare('SELECT seq,task_id,request_id,json FROM events ORDER BY seq').all(),
    receipts: db.prepare('SELECT * FROM receipts ORDER BY request_id').all(),
  }));
}

function seedLiteralSchema3(dbPath, id = 'historical-\u{10000}', requestId = 'historical-request-\u{10001}') {
  const value = task(id);
  const event = { seq: 1, id: 'historical-create', projectId: PROJECT, taskId: value.id, action: 'create', at: AT, actor: ACTOR,
    beforeRevision: 0, afterRevision: 1, details: { requestId } };
  const requestCanonical = JSON.stringify({ projectId: PROJECT, operation: 'create', actor: ACTOR,
    targetId: null, expectedRevision: null, assignmentId: null, input: { id: value.id } }, null, 1) + '\n';
  const resultJSON = JSON.stringify({ task: value, eventSeq: 1, requestId: event.details.requestId }, null, 2) + '\n';
  const db = new DatabaseSync(dbPath);
  try {
    // Literal old physical layout. No current initializer creates this authority.
    db.exec([
      'CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);',
      'CREATE TABLE tasks(id TEXT PRIMARY KEY,native_revision TEXT NOT NULL,json TEXT NOT NULL,comments_count INTEGER,run_history_count INTEGER);',
      'CREATE TABLE resources(id TEXT PRIMARY KEY,native_revision TEXT NOT NULL,json TEXT NOT NULL);',
      'CREATE TABLE events(seq INTEGER PRIMARY KEY,task_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE,json TEXT NOT NULL);',
      'CREATE INDEX events_task_seq ON events(task_id,seq);',
      'CREATE TABLE receipts(request_id TEXT PRIMARY KEY,digest TEXT NOT NULL,operation TEXT NOT NULL,at TEXT NOT NULL,request_canonical TEXT NOT NULL,result_json TEXT NOT NULL);',
      'CREATE TABLE task_comments(task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,ordinal INTEGER NOT NULL,comment_id TEXT,created_at TEXT,created_ms INTEGER,json TEXT NOT NULL,json_bytes INTEGER NOT NULL,json_hash TEXT NOT NULL,PRIMARY KEY(task_id,ordinal));',
      'CREATE TABLE task_run_history(task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,ordinal INTEGER NOT NULL,run_id TEXT,archived_at TEXT,archived_ms INTEGER,json TEXT NOT NULL,json_bytes INTEGER NOT NULL,json_hash TEXT NOT NULL,PRIMARY KEY(task_id,ordinal));',
    ].join('\n'));
    const put = db.prepare('INSERT INTO meta(key,value) VALUES (?,?)');
    for (const [key, content] of [
      ['projectId', encodeSqlString(PROJECT)], ['schemaVersion', '3'],
      ['stringCodecVersion', SQL_STRING_CODEC_VERSION],
      ['ledger', JSON.stringify({ seq: 1, nativeRevision: '-30' })],
      ['importDigest', hash('original legacy portable document')],
    ]) put.run(key, content);
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?)').run(
      encodeSqlString(value.id), '-19', JSON.stringify({ ...value, comments: null, runHistory: null }), 0, 0);
    db.prepare('INSERT INTO events VALUES (?,?,?,?)').run(
      1, encodeSqlString(value.id), encodeSqlString(event.details.requestId), JSON.stringify(event));
    db.prepare('INSERT INTO receipts VALUES (?,?,?,?,?,?)').run(
      encodeSqlString(event.details.requestId), hash(requestCanonical), 'create', AT, requestCanonical, resultJSON);
  } finally { db.close(); }
  return { value, event, requestCanonical, resultJSON };
}

test('SQLite schema3 is not upgraded in place; schema7 import rolls back and rechecks the writer marker', t => {
  const f = fixture(t, { initialize: false });
  const legacy = seedLiteralSchema3(f.options.dbPath);
  const before = physicalFacts(f.options.dbPath);
  const reader = f.open({ readOnly: true });
  const requiresImport = error => error?.code === 'MIGRATION_REQUIRED' &&
    error.details.schemaVersion === '3' && error.details.destinationSchema === '7';
  assert.throws(() => reader.call('snapshot'), requiresImport);
  reader.close();
  assert.throws(() => f.client.call('init'), requiresImport);
  assert.deepEqual(physicalFacts(f.options.dbPath), before);
  assert.equal(inspect(f.options.dbPath, db => db.prepare('PRAGMA journal_mode').get().journal_mode), 'delete');
  const data = exportLegacySqlite({ ...f.options, operationContext: createExecutionContext() });
  assert.equal(data.format, 'shift.sqlite-export.v2');
  assert.equal(data.receipts[0].requestCanonical, legacy.requestCanonical);
  assert.equal(data.receipts[0].digest, hash(legacy.requestCanonical));
  assert.deepEqual(data.receipts[0].result, JSON.parse(legacy.resultJSON));
  assert.deepEqual(data.events, [legacy.event]);

  const dbPath = join(f.directory, 'new.sqlite');
  const target = f.open({ dbPath });
  const failure = new Error('fixture failure after the actual journal INSERT');
  const prepare = DatabaseSync.prototype.prepare;
  let inserted = 0;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = Reflect.apply(prepare, this, arguments);
    if (sql.startsWith('INSERT INTO events(')) {
      const run = statement.run;
      statement.run = function (...args) {
        Reflect.apply(run, this, args);
        inserted++;
        throw failure;
      };
    }
    return statement;
  };
  try { assert.throws(() => target.call('import', { data }), cause => cause === failure); }
  finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(inserted, 1);
  assert.deepEqual(physicalFacts(f.options.dbPath), before);
  assert.deepEqual(inspect(dbPath, db => db.prepare(
    "SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all()), []);

  const peer = f.open({ dbPath });
  const exec = DatabaseSync.prototype.exec;
  let peerResult;
  let intercepted = false;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'BEGIN IMMEDIATE' && !intercepted) {
      intercepted = true;
      peerResult = peer.call('import', { data });
    }
    return Reflect.apply(exec, this, arguments);
  };
  try { assert.deepEqual(target.call('import', { data }), { projectId: PROJECT, imported: false }); }
  finally { DatabaseSync.prototype.exec = exec; }
  assert.equal(intercepted, true);
  assert.deepEqual(peerResult, { projectId: PROJECT, imported: true });
  const after = physicalFacts(dbPath);
  assert.equal(after.version, '7');
  assert.deepEqual(target.call('getTask', { taskId: legacy.value.id }).task, legacy.value);
  assert.deepEqual(target.call('events').events, [legacy.event]);
  assert.equal(Object.hasOwn(target.call('events').events[0], 'subjectKind'), false);
  assert.deepEqual(target.call('getRolePolicy'), { projectId: PROJECT, header: null, roles: [] });
  assert.equal(target.call('getRequest', { requestId: legacy.event.details.requestId }).receipt.digest,
    hash(legacy.requestCanonical));
  assert.deepEqual(target.call('init'), { projectId: PROJECT, initialized: false });
  // The first explicit init starts v5 receipt housekeeping, not another import.
  const initialized = physicalFacts(dbPath);
  const maintenance = initialized.meta.find(item => item.key === 'receiptMaintenance');
  assert.equal(JSON.parse(maintenance.value).pending, false);
  assert.deepEqual({ ...initialized, meta: initialized.meta.filter(item => item !== maintenance) }, after);
  assert.deepEqual(target.call('init'), { projectId: PROJECT, initialized: false });
  assert.deepEqual(physicalFacts(dbPath), initialized);
  target.close();
  assert.deepEqual(f.open({ dbPath, readOnly: true }).call('getTask', { taskId: legacy.value.id }).task, legacy.value);
  assert.deepEqual(physicalFacts(f.options.dbPath), before);
});

test('SQLite schema3 unpaired IDs cannot become a replacement-character task or policy', t => {
  const f = fixture(t, { initialize: false });
  seedLiteralSchema3(f.options.dbPath, 'historical-\ud800', 'historical-request-\ud801');
  const before = physicalFacts(f.options.dbPath);
  const data = exportLegacySqlite({ ...f.options, operationContext: createExecutionContext() });
  const dbPath = join(f.directory, 'refused.sqlite');
  assert.throws(() => f.open({ dbPath }).call('import', { data }), error =>
    error.code === 'LEGACY_EXPORT_INVALID' && Boolean(error.details?.field));
  assert.equal(existsSync(dbPath), false);
  assert.deepEqual(physicalFacts(f.options.dbPath), before);
});

test('SQLite policy commits share exact receipts and events with tasks and roll back a failed receipt write', t => {
  const f = fixture(t);
  assert.deepEqual(f.client.call('snapshot').rolePolicy, { projectId: PROJECT, header: null, roles: [] });
  const first = policyCommand(f.client, 'policy-empty');
  const firstResult = f.client.call('commitRolePolicy', first);
  assert.equal(firstResult.result.revision, 1);
  assert.deepEqual(firstResult.result.result, { policyRevision: 1, roleCount: 0, changedCount: 0, removedCount: 0 });
  assert.deepEqual(f.client.call('snapshot').tasks, []);

  const created = taskCommand(f.client, 'guarded-task', 'task-one');
  const originalCanonical = created.receipt.requestCanonical;
  f.client.call('commit', created);
  const stale = taskCommand(f.client, 'stale-task', 'task-two');
  const second = policyCommand(f.client, 'policy-role', { upsert: [role('role-\u{10000}')] });
  f.client.call('commitRolePolicy', second);
  const stable = f.client.call('export');
  assert.throws(() => f.client.call('commit', stale), code('ROLE_POLICY_REVISION_CONFLICT'));
  assert.deepEqual(f.client.call('export'), stable);
  assert.deepEqual(f.client.call('commitRolePolicy', first),
    { result: firstResult.result, replayed: true, receipt: firstResult.receipt });
  assert.equal(f.client.call('commit', created).replayed, true);
  assert.equal(created.receipt.requestCanonical, originalCanonical);
  assert.equal(Object.hasOwn(JSON.parse(originalCanonical), 'expectedPolicyRevision'), false);

  const changedIntent = clone(first);
  changedIntent.receipt.requestCanonical += ' ';
  changedIntent.receipt.digest = hash(changedIntent.receipt.requestCanonical);
  assert.throws(() => f.client.call('commitRolePolicy', changedIntent), code('REQUEST_ID_CONFLICT'));
  assert.deepEqual(f.client.call('events', { taskId: 'task-one' }).events, [created.event]);
  assert.deepEqual(f.client.call('events').events, [first.event, created.event, second.event]);
  assert.deepEqual(f.client.call('snapshot').rolePolicy,
    { projectId: PROJECT, header: second.policyChanges.header, roles: [] });
  assert.deepEqual(f.client.call('getRolePolicy', { roleIds: ['missing', 'role-\u{10000}'] }).roles,
    [role('role-\u{10000}')]);
  assert.throws(() => f.client.call('getRolePolicy', { roleIds: Array.from({ length: 1001 }, (_, i) => 'r' + i) }),
    code('NATIVE_STATE_CONFLICT'));

  const next = policyCommand(f.client, 'policy-rollback', { remove: ['role-\u{10000}'] });
  const prepare = DatabaseSync.prototype.prepare;
  const failure = new Error('fixture failure after the actual policy receipt INSERT');
  let inserted = 0;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = Reflect.apply(prepare, this, arguments);
    if (sql.startsWith('INSERT INTO receipts(')) {
      const run = statement.run;
      statement.run = function (...args) {
        const result = Reflect.apply(run, statement, args);
        if (args[0] === next.receipt.requestId) { inserted++; throw failure; }
        return result;
      };
    }
    return statement;
  };
  try { assert.throws(() => f.client.call('commitRolePolicy', next), cause => cause === failure); }
  finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(inserted, 1);
  assert.deepEqual(f.client.call('export'), stable);
  assert.equal(f.client.call('getRequest', { requestId: 'policy-rollback' }).receipt, null);
});

test('SQLite policy reads stay selected while portable v2 restores a full catalogue and keeps v1 import identity', t => {
  const f = fixture(t);
  const thousand = Array.from({ length: 1000 }, (_, i) => role('role-' + String(i).padStart(4, '0')));
  const first = policyCommand(f.client, 'first-thousand', { upsert: thousand });
  f.client.call('commitRolePolicy', first);
  const last = policyCommand(f.client, 'last-role', { upsert: [role('role-\u{10001}')] });
  f.client.call('commitRolePolicy', last);
  const prepare = DatabaseSync.prototype.prepare;
  const queries = [];
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql.includes('FROM role_policy_roles')) queries.push(sql);
    return Reflect.apply(prepare, this, arguments);
  };
  try {
    assert.deepEqual(f.client.call('snapshot', { projection: 'selected' }).rolePolicy.roles, []);
    const selected = f.client.call('getRolePolicy', { roleIds: ['role-\u{10001}', 'absent', 'role-0001'] });
    assert.deepEqual(selected.roles, [role('role-\u{10001}'), role('role-0001')]);
    assert.equal(selected.header.roleCount, 1001);
  } finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(queries.length, 1, 'one prepared indexed statement is reused for the three selected IDs');
  assert.match(queries[0], /WHERE role_id=\?/);

  const current = f.client.call('export');
  assert.equal(current.format, 'shift.sqlite-export.v5');
  assert.equal(current.rolePolicy.roles.length, 1001);
  // Retain v2 coverage with original full receipts from the two actual commands.
  const document = clone(current);
  document.format = 'shift.sqlite-export.v2';
  delete document.requestEvents;
  document.receipts = [first, last].map(({ receipt }) => ({
    ...receipt, request: JSON.parse(receipt.requestCanonical),
  }));
  const targetPath = join(f.directory, 'imported.sqlite');
  const target = f.open({ dbPath: targetPath });
  assert.deepEqual(target.call('import', { data: document }), { projectId: PROJECT, imported: true });
  assert.deepEqual(target.call('export'), current);
  assert.deepEqual(target.call('import', { data: document }), { projectId: PROJECT, imported: false });
  assert.equal(target.call('getRequest', { requestId: 'first-thousand' }).receipt.result.revision, 1);
  assert.equal(target.call('getRolePolicy', { roleIds: [] }).header.revision, 2);

  const invalid = clone(document);
  invalid.rolePolicy.header.roleCount--;
  const absentPath = join(f.directory, 'absent-parent', 'rejected.sqlite');
  assert.throws(() => f.open({ dbPath: absentPath }).call('import', { data: invalid }), code('LEGACY_EXPORT_INVALID'));
  assert.equal(existsSync(join(f.directory, 'absent-parent')), false);

  const legacy = {
    format: 'shift.sqlite-export.v1', projectId: PROJECT,
    ledger: { seq: 0, nativeRevision: '1' }, tasks: [], resources: [], events: [], receipts: [],
  };
  const legacyJSON = JSON.stringify(legacy);
  const legacyPath = join(f.directory, 'legacy-import.sqlite');
  const importedLegacy = f.open({ dbPath: legacyPath });
  assert.equal(importedLegacy.call('import', { data: legacy }).imported, true);
  assert.equal(inspect(legacyPath, db => db.prepare("SELECT value FROM meta WHERE key='importDigest'").get().value),
    hash(legacyJSON));
  assert.equal(importedLegacy.call('import', { data: legacy }).imported, false);
  assert.equal(JSON.stringify(legacy), legacyJSON);
  assert.deepEqual(importedLegacy.call('export').rolePolicy, { projectId: PROJECT, header: null, roles: [] });

  const emptyPolicy = f.open({ dbPath: join(f.directory, 'known-empty.sqlite') });
  emptyPolicy.call('init');
  emptyPolicy.call('commitRolePolicy', policyCommand(emptyPolicy, 'known-empty'));
  assert.throws(() => emptyPolicy.call('import', { data: legacy }), code('STORE_NOT_EMPTY'));

  const failingPath = join(f.directory, 'failed-import.sqlite');
  const failing = f.open({ dbPath: failingPath });
  const failure = new Error('fixture failure after the first real imported role row');
  let inserted = 0;
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = Reflect.apply(prepare, this, arguments);
    if (sql === 'INSERT INTO role_policy_roles(role_id,json) VALUES (?,?)') {
      const run = statement.run;
      statement.run = function (...args) {
        const result = Reflect.apply(run, statement, args);
        inserted++;
        throw failure;
      };
    }
    return statement;
  };
  try { assert.throws(() => failing.call('import', { data: document }), cause => cause === failure); }
  finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(inserted, 1);
  failing.close();
  assert.deepEqual(inspect(failingPath, db => db.prepare(
    "SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all()), []);
});
