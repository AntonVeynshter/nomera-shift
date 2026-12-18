import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import {
  claimReceiptMaintenance, handoffReceiptMaintenance, releaseReceiptMaintenance,
  deleteExpiredReceiptBatch, reclaimReceiptPages, RECEIPT_MAINTENANCE_INTERVAL_MS,
  RECEIPT_DELETE_BATCH_SIZE,
} from '../src/sqlite-request-records.mjs';

const PROJECT = 'maintenance-continuation';
const AT = '2026-12-12T00:00:00.000Z';
const DUE = '2026-12-13T00:00:00.000Z';
const ACTOR = { sessionUuid: '40b974d3-e444-48e1-a07b-56ebc80ac426', name: 'Store', role: null };
const CLIENT_URL = new URL('../src/sqlite-client.mjs', import.meta.url).href;
const RECORDS_URL = new URL('../src/sqlite-request-records.mjs', import.meta.url).href;
const hash = text => createHash('sha256').update(text).digest('hex');
const at = milliseconds => new Date(milliseconds).toISOString();

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-maintenance-continuation-'));
  const filename = path.join(directory, 'authority.sqlite');
  const close = [];
  t.after(() => {
    const failures = [];
    for (const dispose of close.reverse()) {
      try { dispose(); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      t.diagnostic('Retained own fixture after close failure: ' + directory);
      throw new AggregateError(failures, 'Own fixture handles did not all close.');
    }
    fs.rmSync(directory, { recursive: true, force: true });
    assert.equal(fs.existsSync(directory), false);
    t.diagnostic(JSON.stringify({ fixtureCleaned: directory }));
  });
  const result = {
    directory, filename,
    client(nowUtc = AT, readOnly = false) {
      const client = createSqliteClient({
        dbPath: filename, projectId: PROJECT, readOnly, now: () => Date.parse(nowUtc),
      });
      close.push(() => client.close());
      return client;
    },
    database() {
      const db = new DatabaseSync(filename);
      close.push(() => { if (db.isOpen) db.close(); });
      // These are observations, not changed durability or timing settings.
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
      assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2);
      assert.equal(db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2);
      return db;
    },
  };
  result.seed = result.client();
  result.seed.call('init');
  return result;
}

function task(id, time = AT) {
  return {
    id, projectId: PROJECT, title: 'Retained task ' + id, source: null,
    revision: 1, state: 'open', priority: 2, role: null, resource: null,
    dependencies: [], acceptance: { criterion: 'Verify retention', requiresAuthorAcceptance: false },
    assignment: null, assignmentGeneration: 0, comments: [], run: null, runHistory: [],
    blocker: null, nextAction: null, currentTechnicalReview: null,
    createdAt: time, updatedAt: time,
  };
}

/** Same production snapshot/commit contract as sqlite-growth-client.test.mjs. */
function createTask(client, value, { resource = false } = {}) {
  const view = client.call('snapshot', { projection: 'selected', fullTaskIds: [value.id] });
  const requestId = 'request-' + value.id;
  const request = {
    projectId: PROJECT, operation: 'create', targetId: null, actor: ACTOR,
    expectedRevision: null, assignmentId: null, input: { title: value.title },
  };
  const requestCanonical = canonicalJson(request);
  const event = {
    seq: view.ledger.seq + 1, id: 'event-' + requestId, projectId: PROJECT,
    taskId: value.id, action: 'create', at: value.updatedAt, actor: ACTOR,
    beforeRevision: 0, afterRevision: value.revision,
    details: { requestId, stateBefore: null, stateAfter: value.state,
      assignmentBefore: null, assignmentAfter: null },
  };
  const input = {
    expectedLedger: view.ledger,
    target: { id: value.id, task: value, expectedNativeRevision: null },
    readGuards: [],
    resourceChanges: resource ? [{
      resourceId: 'retained-resource', expectedNativeRevision: null,
      record: { resourceId: 'retained-resource', holder: null, generation: 7,
        extension: { preserve: ['original', null, 0] } },
    }] : [],
    event,
    receipt: {
      requestId, digest: hash(requestCanonical), operation: 'create',
      at: value.updatedAt, requestCanonical,
      result: { requestId, eventSeq: event.seq, task: value },
    },
  };
  const committed = client.call('commit', input);
  assert.equal(committed.replayed, false);
  assert.equal(committed.result.requestId, requestId);
  return { input, committed };
}

function permanentData(exported) {
  return Object.fromEntries(
    ['format', 'projectId', 'tasks', 'resources', 'events', 'requestEvents', 'ledger', 'rolePolicy']
      .map(key => [key, exported[key]]),
  );
}

function write(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (primary) {
    try { if (db.isTransaction) db.exec('ROLLBACK'); }
    catch (cleanup) { throw new AggregateError([primary, cleanup], 'Writer refusal and rollback both failed.'); }
    throw primary;
  }
}

function maintenanceRaw(db) {
  return db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get()?.value;
}
function maintenance(db) {
  const raw = maintenanceRaw(db);
  return raw === undefined ? null : JSON.parse(raw);
}
function inspectClosed(filename) {
  // Never retain this read handle or snapshot while the next child runs.
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return {
      state: maintenance(db),
      receipts: db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n,
      expired: db.prepare('SELECT COUNT(*) AS n FROM receipts WHERE expires_ms<=?').get(Date.parse(DUE)).n,
    };
  } finally { db.close(); }
}

function rawAuthority(db) {
  return {
    meta: db.prepare('SELECT * FROM meta ORDER BY key').all(),
    tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
    resources: db.prepare('SELECT * FROM resources ORDER BY id').all(),
    events: db.prepare('SELECT * FROM events ORDER BY seq').all(),
    receipts: db.prepare('SELECT * FROM receipts ORDER BY request_id').all(),
  };
}
function refusedWithoutWrites(db, action, code) {
  const before = rawAuthority(db);
  const changes = db.prepare('SELECT total_changes() AS n').get().n;
  assert.throws(() => write(db, action), { code });
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, changes,
    'A refusal must happen before any SQL row mutation, including rolled-back mutation.');
  assert.deepEqual(rawAuthority(db), before);
}
function samePass(actual, initial) {
  assert.equal(actual.cycle, initial.cycle);
  assert.equal(actual.startedAt, initial.startedAt);
  assert.equal(actual.nextAtMs, initial.nextAtMs);
}

/** Each call launches a new native Node process; none is a reused worker. */
function nativeChild(t, program, args, expectedStatus = 0) {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', program, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024,
  });
  const receipt = {
    pid: child.pid ?? null, status: child.status, signal: child.signal,
    error: child.error ? { code: child.error.code, message: child.error.message } : null,
    stderr: child.stderr ?? '',
  };
  t.diagnostic(JSON.stringify({ nativeChild: receipt }));
  assert.equal(child.error, undefined, JSON.stringify(receipt));
  assert.equal(child.signal, null, JSON.stringify(receipt));
  assert.equal(child.status, expectedStatus, JSON.stringify(receipt) + '\n' + child.stdout);
  const value = JSON.parse(child.stdout.trim());
  assert.equal(value.pid, child.pid);
  assert.notEqual(value.pid, process.pid);
  return { ...receipt, value };
}

const READ_CHILD = [
  "import { createSqliteClient } from " + JSON.stringify(CLIENT_URL) + ";",
  "const client = createSqliteClient({ dbPath: process.argv[1], projectId: process.argv[2],",
  "  now: () => Number(process.argv[3]) });",
  "let result, observation;",
  "try {",
  "  result = client.call('getTask', { taskId: 'task-000' });",
  "  observation = client.call('maintenanceStatus');",
  "} finally { client.close(); }",
  "console.log(JSON.stringify({ pid: process.pid, result, observation }));",
].join('\n');

test('96 expired receipts drain across ordinary one-read native clients in one durable pass',
  { timeout: 180000 }, t => {
    const f = fixture(t);
    for (let index = 0; index < 96; index++) {
      const value = task('task-' + String(index).padStart(3, '0'));
      if (index === 0) value.comments = [
        { id: 'retained-comment', kind: 'note', text: 'Permanent task history', createdAt: AT },
      ];
      createTask(f.seed, value, { resource: index === 0 });
    }
    const original = f.seed.call('export');
    assert.equal(original.tasks.length, 96);
    assert.equal(original.resources.length, 1);
    assert.equal(original.events.length, 96);
    assert.equal(original.requestEvents.length, 96);
    assert.equal(original.receipts.length, 96);
    f.seed.close();

    // Expiry changes UTC only. The monotonic operation budget is production default.
    const childArguments = [f.filename, PROJECT, String(Date.parse(DUE))];
    const history = [];
    let initial = null;
    let previousGeneration = null;
    let removed = 0;
    let completed = false;
    for (let index = 0; index < 16; index++) {
      const child = nativeChild(t, READ_CHILD, childArguments);
      assert.deepEqual(child.value.result.task, original.tasks.find(x => x.task.id === 'task-000').task);
      const observed = child.value.observation;
      assert.equal(observed?.error, null, JSON.stringify(observed));
      assert.equal(observed.due, true, 'The unfinished pass must remain available to the next short client.');
      assert.equal(observed.batches, 1, 'An ordinary getTask must do only the default bounded batch pair.');
      assert.ok(observed.removedCount >= 0 && observed.removedCount <= RECEIPT_DELETE_BATCH_SIZE);
      const inspected = inspectClosed(f.filename);
      assert.equal(inspected.state.ownerId, null, 'A completed native child must hand off its unfinished ownership.');
      if (initial === null) {
        initial = inspected.state;
        assert.equal(initial.startedAt, DUE);
        assert.equal(initial.nextAtMs, Date.parse(DUE) + RECEIPT_MAINTENANCE_INTERVAL_MS);
      }
      samePass(inspected.state, initial);
      assert.equal(observed.cycle, initial.cycle);
      assert.equal(observed.nextAtMs, initial.nextAtMs);
      assert.equal(observed.generation, inspected.state.generation);
      if (previousGeneration !== null) assert.equal(inspected.state.generation, previousGeneration + 1);
      previousGeneration = inspected.state.generation;
      removed += observed.removedCount;
      history.push({
        ordinal: index, pid: child.pid, status: child.status, signal: child.signal,
        cycle: observed.cycle, generation: observed.generation, nextAtMs: observed.nextAtMs,
        removed: observed.removedCount, receipts: inspected.receipts,
        complete: observed.complete, handedOff: observed.handedOff ?? false,
      });
      assert.equal(inspected.receipts, 96 - removed);
      if (observed.complete) {
        assert.equal(inspected.receipts, 0);
        assert.equal(inspected.expired, 0);
        assert.equal(inspected.state.pending, false);
        completed = true;
        break;
      }
      assert.equal(observed.handedOff, true);
      assert.equal(inspected.state.pending, true);
    }
    t.diagnostic(JSON.stringify({ ordinaryChildren: history }));
    assert.equal(completed, true, 'Ordinary clients must finish within the bounded 16 calls, without explicit cleanup.');
    assert.ok(history.length >= 3);
    assert.equal(removed, 96);
    assert.equal(history.reduce((sum, item) => sum + item.removed, 0), 96);

    const settled = inspectClosed(f.filename);
    const idleChild = nativeChild(t, READ_CHILD, childArguments);
    assert.equal(idleChild.value.observation.notDue, true);
    assert.equal(idleChild.value.observation.due, false);
    assert.equal(idleChild.value.observation.removedCount, 0);
    assert.equal(idleChild.value.observation.error, null);
    assert.deepEqual(inspectClosed(f.filename), settled, 'A completed pass must not restart before nextAt.');
    const reader = f.client(DUE, true);
    const after = reader.call('export');
    assert.deepEqual(permanentData(after), permanentData(original));
    assert.deepEqual(after.receipts, []);
    reader.close();
  });

test('two handles exclude owners, fence handoffs, and permit a real domain writer between batches', t => {
  const f = fixture(t);
  createTask(f.seed, task('before'));
  f.seed.close();
  const a = f.database(), b = f.database();
  const first = write(a, () => claimReceiptMaintenance(a, { ownerId: 'owner-a', nowUtc: DUE }));
  assert.equal(first.pending, true);
  const ownedRaw = maintenanceRaw(a);
  assert.equal(write(b, () => claimReceiptMaintenance(b, { ownerId: 'owner-b', nowUtc: DUE })), null);
  assert.equal(maintenanceRaw(a), ownedRaw);
  assert.deepEqual(write(a, () => deleteExpiredReceiptBatch(a, { claim: first, nowUtc: DUE, limit: 1 })),
    { removedCount: 1, more: false });
  assert.equal(a.isTransaction, false);
  assert.equal(b.isTransaction, false);

  const peer = f.client(DUE);
  const result = createTask(peer, task('between-batches', DUE)).committed;
  assert.equal(result.result.revision, 1);
  assert.equal(peer.call('getTask', { taskId: 'between-batches' }).task.id, 'between-batches');
  assert.equal(peer.call('export').ledger.seq, 2);
  peer.close();
  assert.equal(maintenanceRaw(a), ownedRaw, 'Domain progress must not steal the active maintenance token.');

  const yielded = write(a, () => handoffReceiptMaintenance(a, { claim: first, nowUtc: DUE }));
  assert.equal(yielded.ownerId, null);
  samePass(yielded, first);
  refusedWithoutWrites(a, () => deleteExpiredReceiptBatch(a, { claim: yielded, nowUtc: DUE }),
    'MAINTENANCE_CLAIM_EXPIRED');
  refusedWithoutWrites(a, () => releaseReceiptMaintenance(a, { claim: yielded, nowUtc: DUE }),
    'MAINTENANCE_CLAIM_EXPIRED');
  const second = write(b, () => claimReceiptMaintenance(b, { ownerId: 'owner-b', nowUtc: DUE }));
  assert.equal(second.generation, first.generation + 1);
  samePass(second, first);
  for (const action of [
    () => deleteExpiredReceiptBatch(a, { claim: first, nowUtc: DUE }),
    () => reclaimReceiptPages(a, { claim: first, nowUtc: DUE }),
    () => handoffReceiptMaintenance(a, { claim: first, nowUtc: DUE }),
    () => releaseReceiptMaintenance(a, { claim: first, nowUtc: DUE }),
  ]) refusedWithoutWrites(a, action, 'MAINTENANCE_CLAIM_EXPIRED');
  assert.deepEqual(write(b, () => deleteExpiredReceiptBatch(b, { claim: second, nowUtc: DUE })),
    { removedCount: 0, more: false });
  const released = write(b, () => releaseReceiptMaintenance(b, { claim: second, nowUtc: DUE }));
  assert.equal(released.pending, false);
  assert.equal(released.ownerId, null);
  samePass(released, first);
});

test('bound detail work resumes when receipt work is complete and an unbound caller cannot clear it', t => {
  const f = fixture(t); f.seed.close();
  const a = f.database(), b = f.database();
  const first = write(a, () => claimReceiptMaintenance(a, {
    ownerId: 'bound-a', nowUtc: DUE, includeDetails: true,
  }));
  const yielded = write(a, () => handoffReceiptMaintenance(a, {
    claim: first, nowUtc: DUE, pending: false, detailsState: 'pending',
  }));
  assert.equal(yielded.pending, false);
  assert.equal(yielded.detailsState, 'pending');
  const untouched = maintenanceRaw(a);
  assert.equal(write(b, () => claimReceiptMaintenance(b, {
    ownerId: 'unbound', nowUtc: DUE, includeDetails: false,
  })), null);
  assert.equal(maintenanceRaw(a), untouched);
  const resumed = write(b, () => claimReceiptMaintenance(b, {
    ownerId: 'bound-b', nowUtc: DUE, includeDetails: true,
  }));
  assert.equal(resumed.pending, false);
  assert.equal(resumed.detailsState, 'pending');
  assert.equal(resumed.generation, first.generation + 1);
  samePass(resumed, first);
  refusedWithoutWrites(b, () => handoffReceiptMaintenance(b, {
    claim: resumed, nowUtc: DUE, pending: false, detailsState: 'unbound',
  }), 'INVALID_INPUT');
  const complete = write(b, () => releaseReceiptMaintenance(b, {
    claim: resumed, nowUtc: DUE, detailsState: 'complete',
  }));
  assert.equal(complete.detailsState, 'complete');
  assert.equal(complete.pending, false);
});

for (const phase of ['complete', 'deferred']) {
  test('detail phase ' + phase + ' survives receipt handoffs and cannot restart within its cycle', t => {
    const f = fixture(t); f.seed.close();
    const a = f.database(), b = f.database();
    const first = write(a, () => claimReceiptMaintenance(a, {
      ownerId: 'bound-first', nowUtc: DUE, includeDetails: true,
    }));
    const yielded = write(a, () => handoffReceiptMaintenance(a, {
      claim: first, nowUtc: DUE, pending: true, detailsState: phase,
    }));
    assert.equal(yielded.detailsState, phase);
    const second = write(b, () => claimReceiptMaintenance(b, {
      ownerId: 'bound-second', nowUtc: DUE, includeDetails: true,
    }));
    assert.equal(second.detailsState, phase);
    assert.equal(second.pending, true);
    samePass(second, first);
    for (const forbidden of ['pending', 'unbound']) {
      refusedWithoutWrites(b, () => handoffReceiptMaintenance(b, {
        claim: second, nowUtc: DUE, pending: true, detailsState: forbidden,
      }), 'INVALID_INPUT');
    }
    const preserved = write(b, () => handoffReceiptMaintenance(b, { claim: second, nowUtc: DUE }));
    assert.equal(preserved.detailsState, phase);
    const third = write(a, () => claimReceiptMaintenance(a, {
      ownerId: 'unbound-third', nowUtc: DUE, includeDetails: false,
    }));
    assert.equal(third.detailsState, phase);
    assert.equal(third.generation, first.generation + 2);
    samePass(third, first);
    const finished = write(a, () => releaseReceiptMaintenance(a, { claim: third, nowUtc: DUE }));
    assert.equal(finished.detailsState, phase);
    assert.equal(finished.pending, false);
    assert.equal(write(b, () => claimReceiptMaintenance(b, {
      ownerId: 'bound-fourth', nowUtc: DUE, includeDetails: true,
    })), null);
  });
}

test('a late-bound caller adopts one unbound completed receipt pass without a new schedule', t => {
  const f = fixture(t); f.seed.close();
  const a = f.database(), b = f.database();
  const first = write(a, () => claimReceiptMaintenance(a, { ownerId: 'unbound-first', nowUtc: DUE }));
  const completedReceipts = write(a, () => releaseReceiptMaintenance(a, { claim: first, nowUtc: DUE }));
  assert.equal(completedReceipts.pending, false);
  assert.equal(completedReceipts.detailsState, 'unbound');
  const beforeAdoption = maintenanceRaw(a);
  assert.equal(write(b, () => claimReceiptMaintenance(b, { ownerId: 'unbound-again', nowUtc: DUE })), null);
  assert.equal(maintenanceRaw(a), beforeAdoption);
  const bound = write(b, () => claimReceiptMaintenance(b, {
    ownerId: 'late-bound', nowUtc: DUE, includeDetails: true,
  }));
  samePass(bound, first);
  assert.equal(bound.generation, first.generation + 1);
  assert.equal(bound.pending, false);
  assert.equal(bound.detailsState, 'pending');
  write(b, () => releaseReceiptMaintenance(b, { claim: bound, nowUtc: DUE, detailsState: 'complete' }));
  const finished = maintenanceRaw(a);
  assert.equal(write(a, () => claimReceiptMaintenance(a, {
    ownerId: 'late-bound-again', nowUtc: DUE, includeDetails: true,
  })), null);
  assert.equal(maintenanceRaw(a), finished);
});

const EXIT_WITH_OWNED_CLAIM = [
  "import fs from 'node:fs';",
  "import { DatabaseSync } from 'node:sqlite';",
  "import { claimReceiptMaintenance } from " + JSON.stringify(RECORDS_URL) + ";",
  "const db = new DatabaseSync(process.argv[1]);",
  "db.exec('BEGIN IMMEDIATE');",
  "const claim = claimReceiptMaintenance(db, { ownerId: 'exited-native-owner', nowUtc: process.argv[2] });",
  "db.exec('COMMIT');",
  "fs.writeSync(1, JSON.stringify({ pid: process.pid, claim }));",
  "// Deliberate process termination after durable COMMIT: no JS close or handoff.",
  "process.exit(73);",
].join('\n');

for (const recovery of ['scheduled expiry', 'UTC rollback']) {
  test('an exited owner is retained until ' + recovery + ', then its token is fenced',
    { timeout: 90000 }, t => {
      const f = fixture(t); f.seed.close();
      const exited = nativeChild(t, EXIT_WITH_OWNED_CLAIM, [f.filename, DUE], 73);
      const original = exited.value.claim;
      const db = f.database();
      assert.deepEqual(maintenance(db), original);
      assert.equal(original.ownerId, 'exited-native-owner');
      const before = maintenanceRaw(db);
      const justBeforeExpiry = at(original.nextAtMs - 1);
      assert.equal(write(db, () => claimReceiptMaintenance(db, {
        ownerId: 'new-owner', nowUtc: justBeforeExpiry, includeDetails: true,
      })), null);
      assert.equal(maintenanceRaw(db), before, 'Observed process exit does not authorize early theft.');

      const recoveryTime = recovery === 'scheduled expiry'
        ? at(original.nextAtMs) : at(Date.parse(original.startedAt) - 1);
      const fresh = write(db, () => claimReceiptMaintenance(db, {
        ownerId: 'new-owner', nowUtc: recoveryTime, includeDetails: true,
      }));
      assert.equal(fresh.generation, original.generation + 1);
      assert.equal(fresh.cycle, fresh.generation);
      assert.notEqual(fresh.cycle, original.cycle);
      assert.equal(fresh.startedAt, recoveryTime);
      assert.equal(fresh.nextAtMs, Date.parse(recoveryTime) + RECEIPT_MAINTENANCE_INTERVAL_MS);
      assert.equal(fresh.detailsState, 'pending');
      assert.equal(fresh.pending, true);
      refusedWithoutWrites(db, () => releaseReceiptMaintenance(db, {
        claim: original, nowUtc: recoveryTime,
      }), 'MAINTENANCE_CLAIM_EXPIRED');
      write(db, () => releaseReceiptMaintenance(db, {
        claim: fresh, nowUtc: recoveryTime, detailsState: 'deferred',
      }));
    });
}

test('only omitted legacy phase fields normalize; explicit malformed state and generation overflow refuse without writes', t => {
  const f = fixture(t); f.seed.close();
  const db = f.database();
  const putRaw = raw => write(db, () => db.prepare(
    "INSERT INTO meta(key,value) VALUES ('receiptMaintenance',?) " +
    'ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  ).run(raw));
  const legacy = {
    ownerId: null, generation: 3, startedAt: DUE,
    nextAtMs: Date.parse(DUE) + RECEIPT_MAINTENANCE_INTERVAL_MS,
  };
  putRaw(JSON.stringify(legacy));
  const unchangedLegacy = maintenanceRaw(db);
  assert.equal(write(db, () => claimReceiptMaintenance(db, { ownerId: 'unbound', nowUtc: DUE })), null);
  assert.equal(maintenanceRaw(db), unchangedLegacy);
  const adopted = write(db, () => claimReceiptMaintenance(db, {
    ownerId: 'bound', nowUtc: DUE, includeDetails: true,
  }));
  assert.equal(adopted.cycle, 3);
  assert.equal(adopted.generation, 4);
  assert.equal(adopted.pending, false);
  assert.equal(adopted.detailsState, 'pending');

  const valid = { ...legacy, cycle: 3, pending: true, detailsState: 'pending' };
  const malformed = [
    ['JSON null', 'null'], ['JSON boolean', 'false'], ['JSON number', '0'],
    ['JSON string', '"invalid"'], ['JSON array', '[]'], ['invalid JSON', '{'],
    ['unknown detail phase', JSON.stringify({ ...valid, detailsState: 'unknown' })],
    ['explicit null detail phase', JSON.stringify({ ...valid, detailsState: null })],
    ['explicit null pending', JSON.stringify({ ...valid, pending: null })],
    ['nonboolean pending', JSON.stringify({ ...valid, pending: 1 })],
    ['explicit null cycle', JSON.stringify({ ...valid, cycle: null })],
    ['zero cycle', JSON.stringify({ ...valid, cycle: 0 })],
    ['cycle beyond generation', JSON.stringify({ ...valid, cycle: 4 })],
    ['zero generation', JSON.stringify({ ...valid, generation: 0 })],
    ['fractional generation', JSON.stringify({ ...valid, generation: 3.5 })],
    ['generation exhausted', JSON.stringify({
      ...valid, generation: Number.MAX_SAFE_INTEGER, cycle: Number.MAX_SAFE_INTEGER,
    })],
  ];
  for (const [reason, raw] of malformed) {
    putRaw(raw);
    refusedWithoutWrites(db, () => claimReceiptMaintenance(db, {
      ownerId: 'cannot-overwrite-invalid-state', nowUtc: DUE, includeDetails: true,
    }), 'NATIVE_STATE_CONFLICT');
    assert.equal(maintenanceRaw(db), raw, reason);
    t.diagnostic('Refused without SQL mutations: ' + reason);
  }

  putRaw(JSON.stringify(valid));
  const owned = write(db, () => claimReceiptMaintenance(db, {
    ownerId: 'valid-owner', nowUtc: DUE, includeDetails: true,
  }));
  for (const changes of [
    { pending: null }, { pending: 'true' }, { detailsState: null }, { detailsState: 'invalid' },
  ]) {
    refusedWithoutWrites(db, () => handoffReceiptMaintenance(db, {
      claim: owned, nowUtc: DUE, ...changes,
    }), 'INVALID_INPUT');
  }
  refusedWithoutWrites(db, () => claimReceiptMaintenance(db, {
    ownerId: 'bad-capability', nowUtc: DUE, includeDetails: null,
  }), 'INVALID_INPUT');
  write(db, () => releaseReceiptMaintenance(db, { claim: owned, nowUtc: DUE, detailsState: 'complete' }));
});
