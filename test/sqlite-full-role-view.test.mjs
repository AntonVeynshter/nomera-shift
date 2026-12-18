import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, canonicalJSON } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';

const PROJECT = 'role-native-cursor-fixture';
const ROLE = 'role\u0000\u{10000}';
const OTHER_ROLE = 'role\u0000\ufffd';
const CHIEF = 'chief';
const NOW = Date.UTC(2026, 11, 12, 12);
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Role view owner' };
const PEER = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Role view peer' };
const isCode = code => error => error?.code === code;

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-sever-role-cursor-')));
  const options = {
    dbPath: join(root, 'authority.sqlite'), projectId: PROJECT, now: () => NOW,
    rolePolicies: { [ROLE]: { capacity: 3 }, [OTHER_ROLE]: { capacity: 3 }, [CHIEF]: { capacity: 3 } },
    rolePolicyAuthority: { roleIds: [CHIEF] },
  };
  const handles = [];
  let complete = false;
  const track = (value, kind) => { handles.push({ value, kind }); return value; };
  t.after(() => {
    const errors = [];
    let closed = 0;
    for (const handle of [...handles].reverse()) {
      if (handle.kind === 'raw') {
        try { if (handle.value.isTransaction === true) handle.value.exec('ROLLBACK'); }
        catch (error) { errors.push(error); }
      }
      try { handle.value.close(); closed++; } catch (error) { errors.push(error); }
    }
    if (complete && errors.length === 0 && closed === handles.length) {
      rmSync(root, { recursive: true, force: false });
      t.diagnostic('ROLE_CURSOR_FIXTURE_CLOSED ' + JSON.stringify({ root, closed, removed: true }));
    } else {
      t.diagnostic('RETAINED_ROLE_CURSOR_FIXTURE ' + JSON.stringify({ root, closed, expected: handles.length, complete, closeErrors: errors.length }));
    }
    if (errors.length) throw new AggregateError(errors, 'Role cursor fixture cleanup failed; evidence retained.');
  });
  const writer = track(openStore({ ...options, initialize: true }), 'store');
  const reader = track(createSqliteClient({ dbPath: options.dbPath, projectId: PROJECT, now: options.now, readOnly: true }), 'client');
  const raw = track(new DatabaseSync(options.dbPath, { allowExtension: false }), 'raw');
  assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(raw.prepare('PRAGMA synchronous').get().synchronous, 2);
  const storedTask = receipt => {
    assert.equal(receipt.target.kind, 'task');
    return writer.getTask(receipt.target.id);
  };
  const create = (id, role = ROLE, extra = {}) => storedTask(writer.createTask({
    id, title: id, role, acceptance: 'Retain full cards and physical role selection.', ...extra,
  }, { actor: ACTOR, requestId: randomUUID() }));
  const context = task => ({
    actor: ACTOR, requestId: randomUUID(), expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
  });
  return {
    root, options, writer, reader, raw, create, context,
    claim: task => storedTask(writer.claimTask(task.id, {}, context(task))),
    store: extra => track(openStore({ ...options, ...extra }), 'store'),
    client: () => track(createSqliteClient({ dbPath: options.dbPath, projectId: PROJECT, now: options.now }), 'client'),
    complete() { complete = true; },
  };
}

// The same behavioral file runs on the unchanged ResourceView baseline and
// candidate. A native client without the private optimization uses its existing
// selected port; no expected result is derived from the new cursor.
function selectedFullView(client, query, cache) {
  return typeof client.fullViewRoleTasks === 'function'
    ? client.fullViewRoleTasks(query, cache)
    : client.call('roleTasks', query);
}

function projectionRows(raw) {
  return raw.prepare('SELECT task_id,native_revision,role,order_key,metadata_json FROM task_meta ORDER BY task_id').all();
}

test('full role view preserves physical-role versus metadata mismatch refusal', t => {
  const f = fixture(t);
  const target = f.create('a-target');
  const peer = f.create('z-peer');
  f.create('roleless', null);
  const row = f.raw.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(encodeSqlString(peer.id));
  const metadata = JSON.parse(row.metadata_json);
  metadata.role = OTHER_ROLE;
  f.raw.prepare('UPDATE task_meta SET metadata_json=? WHERE task_id=?').run(JSON.stringify(metadata), encodeSqlString(peer.id));
  const before = f.reader.call('export'), projected = projectionRows(f.raw);
  const observer = f.store({ readOnly: true });
  assert.throws(() => observer.getRoleContext([ROLE], { actor: PEER }), error =>
    error?.code === 'HELPER_PROTOCOL' && /selected role returned invalid task metadata/.test(error.message));
  assert.deepEqual(f.reader.call('export'), before);
  assert.deepEqual(projectionRows(f.raw), projected);
  assert.deepEqual(f.writer.getTask(target.id), target);
  assert.deepEqual(f.writer.getTask(peer.id), peer);
  f.complete();
});

test('full role view keeps native order and physical exclusion after full-card hydration', t => {
  const f = fixture(t);
  const a = f.claim(f.create('a-chief\u0000', CHIEF));
  const z = f.claim(f.create('z-chief-\u{10000}', CHIEF));
  f.create('roleless', null);
  f.raw.prepare('UPDATE task_meta SET order_key=? WHERE task_id=?').run(Buffer.from([2]), encodeSqlString(a.id));
  f.raw.prepare('UPDATE task_meta SET order_key=? WHERE task_id=?').run(Buffer.from([1]), encodeSqlString(z.id));
  let controller, observed;
  controller = f.store({
    authorize({ action }) {
      if (action === 'role_policy_update') {
        observed = controller.getRoleContext([CHIEF], { actor: ACTOR });
        assert.deepEqual(observed.tasks.find(task => task.id === a.id), a);
        assert.deepEqual(observed.tasks.find(task => task.id === z.id), z);
        assert.ok(Object.hasOwn(observed.tasks.find(task => task.id === a.id), 'acceptance'));
      }
      return true;
    },
  });
  controller.updateRolePolicy({ upsert: [{ id: CHIEF, capacity: 3 }] }, {
    actor: ACTOR, requestId: randomUUID(), expectedPolicyRevision: null,
  });
  assert.ok(observed);
  const policyEvent = controller.events({ limit: 1000 }).items.find(event => event.action === 'role_policy_update');
  assert.ok(policyEvent);
  assert.equal(policyEvent.details.authority.taskId, z.id,
    'The first qualified physical role row is z, despite the full task map starting with a.');
  assert.deepEqual(controller.getTask(a.id), a);
  assert.deepEqual(controller.getTask(z.id), z);

  // Keep physical ID separate from the projected metadata ID. Full-card overlay
  // recovers the original a card, but a role exclusion must still use its stored key.
  const row = f.raw.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(encodeSqlString(a.id));
  const metadata = JSON.parse(row.metadata_json);
  metadata.id = 'metadata-alias-\ufffd';
  f.raw.prepare('UPDATE task_meta SET metadata_json=? WHERE task_id=?').run(JSON.stringify(metadata), encodeSqlString(a.id));
  f.reader.readTransaction(() => {
    const snapshot = f.reader.call('snapshot', { projection: 'policy', fullTaskIds: [a.id] });
    assert.deepEqual(snapshot.tasks.find(entry => entry.task.id === a.id).task, a);
    const cache = {};
    const all = selectedFullView(f.reader, { roleId: CHIEF }, cache);
    assert.deepEqual(all.tasks.map(entry => entry.task.id), [z.id, metadata.id]);
    const excluded = selectedFullView(f.reader, { roleId: CHIEF, excludeTaskId: a.id }, cache);
    assert.deepEqual(excluded.tasks.map(entry => entry.task.id), [z.id]);
    assert.deepEqual(excluded, f.reader.call('roleTasks', { roleId: CHIEF, excludeTaskId: a.id }));
    assert.deepEqual(snapshot.tasks.find(entry => entry.task.id === a.id).task, a);
  });
  f.complete();
});

test('full role view stays in the original peer-commit snapshot and exhausted budget', t => {
  const f = fixture(t);
  const initial = f.create('before');
  f.create('roleless', null);
  let first;
  f.reader.readTransaction(() => {
    const snapshot = f.reader.call('snapshot', { projection: 'policy' });
    const cache = {};
    first = selectedFullView(f.reader, { roleId: ROLE }, cache);
    assert.deepEqual(first.ledger, snapshot.ledger);
    assert.deepEqual(first.tasks.map(entry => entry.task.id), [initial.id]);
    f.create('committed-by-peer');
    assert.deepEqual(selectedFullView(f.reader, { roleId: ROLE }, cache), first);
    assert.deepEqual(selectedFullView(f.reader, { roleId: OTHER_ROLE }, cache), { tasks: [], ledger: first.ledger });
  });
  let fresh;
  f.reader.readTransaction(() => {
    f.reader.call('snapshot', { projection: 'policy' });
    fresh = selectedFullView(f.reader, { roleId: ROLE }, {});
  });
  assert.equal(fresh.ledger.seq, first.ledger.seq + 1);
  assert.deepEqual(fresh.tasks.map(entry => entry.task.id), ['before', 'committed-by-peer']);

  let clock = 0;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => clock });
  f.reader.readTransaction(() => {
    f.reader.call('snapshot', { projection: 'policy' });
    const cache = {};
    selectedFullView(f.reader, { roleId: ROLE }, cache);
    clock = 100;
    const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
    const calls = [];
    DatabaseSync.prototype.prepare = function (...args) {
      calls.push(['prepare', args[0]]);
      return Reflect.apply(prepare, this, args);
    };
    DatabaseSync.prototype.exec = function (...args) {
      calls.push(['exec', args[0]]);
      return Reflect.apply(exec, this, args);
    };
    try {
      assert.throws(() => selectedFullView(f.reader, { roleId: ROLE, excludeTaskId: 'before' }, cache),
        isCode('RUN_DEADLINE_EXCEEDED'));
      assert.deepEqual(calls, [], 'Exhausted original context refuses before new SQL; no replacement budget.');
    } finally {
      DatabaseSync.prototype.prepare = prepare;
      DatabaseSync.prototype.exec = exec;
    }
  }, { operationContext });
  assert.equal(clock, 100);
  assert.deepEqual(f.reader.call('roleTasks', { roleId: ROLE }), fresh);
  f.complete();
});

test('full role view observes its own task changes inside a retained writer', t => {
  const f = fixture(t);
  const seed = f.create('writer-target', ROLE, { resource: null });
  assert.equal(seed.assignment, null);
  assert.equal(seed.resource, null);
  const native = f.client();
  let expectedTask, expectedEventSeq, requestId;
  native.transaction(() => {
    const cache = {};
    const before = selectedFullView(native, { roleId: ROLE }, cache);
    assert.deepEqual(before.tasks.map(entry => entry.task.id), [seed.id]);
    const snapshot = native.call('snapshot', { projection: 'selected', fullTaskIds: [seed.id] });
    const entry = snapshot.tasks.find(value => value.task.id === seed.id);
    const at = new Date(NOW).toISOString();
    const actor = { ...ACTOR, role: null };
    requestId = randomUUID();
    const changes = { title: 'Changed inside retained writer', role: OTHER_ROLE };
    const task = { ...entry.task, ...changes, revision: entry.task.revision + 1, updatedAt: at };
    const requestCanonical = canonicalJSON({
      projectId: PROJECT, operation: 'edit', targetId: task.id, actor,
      expectedRevision: entry.task.revision, assignmentId: entry.task.assignment?.id ?? null,
      assignmentGeneration: entry.task.assignmentGeneration, input: changes,
    });
    const eventSeq = snapshot.ledger.seq + 1;
    const input = {
      expectedLedger: snapshot.ledger,
      expectedPolicyRevision: snapshot.rolePolicy.header?.revision ?? null,
      target: { id: task.id, expectedNativeRevision: entry.nativeRevision, task },
      readGuards: [], resourceChanges: [],
      event: {
        seq: eventSeq, id: randomUUID(), projectId: PROJECT, taskId: task.id,
        action: 'edit', at, actor, beforeRevision: entry.task.revision, afterRevision: task.revision,
        details: { requestId, changedFields: ['title', 'role'], stateBefore: entry.task.state,
          stateAfter: task.state, assignmentBefore: null, assignmentAfter: null },
      },
      receipt: {
        requestId, digest: createHash('sha256').update(requestCanonical).digest('hex'),
        operation: 'edit', at, requestCanonical,
        result: { task, eventSeq, requestId },
      },
    };
    const committed = native.call('commit', input);
    assert.equal(committed.replayed, false);
    assert.equal(committed.result.revision, task.revision);
    const exactOld = native.call('roleTasks', { roleId: ROLE });
    assert.deepEqual(exactOld.tasks, []);
    assert.equal(exactOld.ledger.seq, eventSeq);
    assert.equal(exactOld.ledger.seq, before.ledger.seq + 1);
    assert.deepEqual(selectedFullView(native, { roleId: ROLE }, cache), exactOld,
      'The retained writer must observe its own role move, with the same ledger and rows as the indexed reader.');
    const exactNew = native.call('roleTasks', { roleId: OTHER_ROLE });
    assert.equal(exactNew.ledger.seq, eventSeq);
    assert.equal(exactNew.tasks.find(value => value.task.id === seed.id).task.title, changes.title);
    assert.equal(exactNew.tasks.find(value => value.task.id === seed.id).task.revision, task.revision);
    assert.deepEqual(selectedFullView(native, { roleId: OTHER_ROLE }, cache), exactNew);
    expectedTask = task;
    expectedEventSeq = eventSeq;
  });
  assert.deepEqual(f.writer.getTask(seed.id), expectedTask);
  const event = f.writer.events({ limit: 1000 }).items.find(value => value.details?.requestId === requestId);
  assert.ok(event);
  assert.equal(event.seq, expectedEventSeq);
  assert.equal(event.action, 'edit');
  assert.equal(event.afterRevision, expectedTask.revision);
  assert.deepEqual(f.reader.call('roleTasks', { roleId: ROLE }).tasks, []);
  f.complete();
});

test('read transactions isolate ledger DTOs and projection admission across peer commits', t => {
  const f = fixture(t);
  const seed = f.create('metadata-before');
  const versionKey = 'taskProjectionVersion';
  const originalVersion = f.raw.prepare('SELECT value FROM meta WHERE key=?').get(versionKey)?.value;
  assert.equal(originalVersion, '3');
  const invalidVersion = 'invalid-owned-read-metadata-case';
  let initialLedger, peer, restoreVersion = false, primary, primaryFailed = false;
  try {
    f.reader.readTransaction(() => {
      const first = f.reader.call('snapshot', { projection: 'policy' });
      assert.deepEqual(first.tasks.map(entry => entry.task.id), [seed.id]);
      initialLedger = structuredClone(first.ledger);
      // This belongs to the caller; a subsequent read must parse a fresh DTO.
      first.ledger.seq = -1;
      first.ledger.nativeRevision = 'caller-only-not-a-native-revision';
      first.ledger.callerOnly = { changed: true };
      const detached = f.reader.call('getTasks', { taskIds: [seed.id] });
      assert.deepEqual(detached.ledger, initialLedger);
      assert.notStrictEqual(detached.ledger, first.ledger);
      assert.deepEqual(detached.tasks[0].task, seed);

      // A real Store commit and a real metadata change use other connections.
      peer = f.create('metadata-peer');
      restoreVersion = true;
      assert.equal(f.raw.prepare('UPDATE meta SET value=? WHERE key=?')
        .run(invalidVersion, versionKey).changes, 1);
      const sameView = f.reader.call('snapshot', { projection: 'policy' });
      assert.deepEqual(sameView.tasks, first.tasks);
      assert.deepEqual(sameView.ledger, initialLedger);
      assert.notStrictEqual(sameView.ledger, detached.ledger);
    });

    // Complete task reads do not depend on the derived projection. The next
    // view sees the committed peer and ledger, then independently rejects its
    // now-invalid projection marker through the public policy read.
    f.reader.readTransaction(() => {
      const fresh = f.reader.call('getTasks', { taskIds: [seed.id, peer.id] });
      assert.deepEqual(fresh.tasks.map(entry => entry.task), [seed, peer]);
      assert.equal(fresh.ledger.seq, initialLedger.seq + 1);
      assert.notEqual(fresh.ledger.nativeRevision, initialLedger.nativeRevision);
      assert.equal(Object.hasOwn(fresh.ledger, 'callerOnly'), false);
      assert.throws(() => f.reader.call('snapshot', { projection: 'policy' }),
        error => error?.code === 'NATIVE_STATE_CONFLICT'
          && error.message === 'Unsupported SQLite task projection version.');
    });
  } catch (error) {
    primaryFailed = true;
    primary = error;
    throw error;
  } finally {
    if (restoreVersion) {
      try {
        assert.equal(f.raw.prepare('UPDATE meta SET value=? WHERE key=?')
          .run(originalVersion, versionKey).changes, 1);
        assert.equal(f.raw.prepare('SELECT value FROM meta WHERE key=?').get(versionKey)?.value,
          originalVersion);
      } catch (restorationError) {
        if (primaryFailed) throw new AggregateError([primary, restorationError],
          'Read metadata test failed and its owned projection marker could not be restored.',
          { cause: primary });
        throw restorationError;
      }
    }
  }
  const restored = f.reader.call('snapshot', { projection: 'policy' });
  assert.deepEqual(restored.tasks.map(entry => entry.task.id), [seed.id, peer.id]);
  assert.equal(restored.ledger.seq, initialLedger.seq + 1);
  assert.equal(Object.hasOwn(restored.ledger, 'callerOnly'), false);
  f.complete();
});

function headRefusalDomainState(f) {
  const { tasks, resources, ledger, rolePolicy, events, requestEvents, receipts } = f.reader.call('export');
  // Explicit domain data only: admission/maintenance metadata and SQLite's
  // physical change sequence are not required to rewind after registration.
  return {
    tasks, resources, ledger, rolePolicy, events, requestEvents, receipts,
    projection: f.raw.prepare('SELECT * FROM task_meta ORDER BY task_id').all(),
  };
}

function atVisibleHeadRegistration(f, original, inject) {
  const read = f.raw.prepare('SELECT value FROM meta WHERE key=?');
  assert.equal(read.get('writerAdmission.v1')?.value, undefined,
    'This owned fixture must have no prior pending registration before the negative call.');
  const state = { armed: false, observed: null };
  const operationContext = Object.freeze({
    remainingMs() {
      const remaining = original.remainingMs();
      if (remaining > 0 && state.armed && state.observed === null) {
        const text = read.get('writerAdmission.v1')?.value;
        if (typeof text === 'string') {
          const queue = JSON.parse(text);
          const head = queue.tickets?.[0];
          if (head) {
            state.observed = { text, ticketId: head.id, pid: head.pid };
            assert.equal(head.pid, process.pid,
              'Only the current call in this isolated fixture may trigger the boundary.');
            // Visibility through this other autocommit connection proves the
            // registration is durable; no SQL/native method is intercepted.
            inject();
          }
        }
      }
      // Never manufacture an allowance. In the deadline case this second
      // delegation observes the original clock's now-exhausted deadline.
      return original.remainingMs();
    },
  });
  return { state, operationContext };
}

function finishHeadRefusalEvidence(t, f, kind, observed, error) {
  const queueAfter = f.raw.prepare('SELECT value FROM meta WHERE key=?')
    .get('writerAdmission.v1')?.value ?? null;
  t.diagnostic('HEAD_ADMISSION_REFUSAL ' + JSON.stringify({
    kind, registered: observed, queueAfter,
    publicError: { code: error.code, message: error.message },
    cleanupError: error.cleanupError ? {
      code: error.cleanupError.code ?? null, message: error.cleanupError.message ?? null,
    } : null,
    admissionCleanup: error.admissionCleanup?.status ?? null,
  }));
  // No queue-empty oracle, compensating mutation, fresh Store write or wait.
  // Any surviving advisory row is retained with the closed fixture for review.
  if (queueAfter === null) f.complete();
}

test('planned Store write rechecks project identity after durable registration', t => {
  const f = fixture(t);
  f.create('head-identity-before');
  const before = headRefusalDomainState(f);
  const readMarker = f.raw.prepare('SELECT value FROM meta WHERE key=?');
  const originalProject = readMarker.get('projectId')?.value;
  assert.equal(originalProject, encodeSqlString(PROJECT));
  const foreignProject = encodeSqlString(PROJECT + '-foreign-head-boundary');
  const original = createExecutionContext({ deadlineMs: 60000 }, { now: () => 0 });
  let restoreProject = false, reported, primary, primaryFailed = false;
  const boundary = atVisibleHeadRegistration(f, original, () => {
    restoreProject = true;
    f.raw.prepare('UPDATE meta SET value=? WHERE key=?').run(foreignProject, 'projectId');
    assert.equal(readMarker.get('projectId')?.value, foreignProject);
  });
  // Store constructor/read admission uses the same original context, with the
  // seam unarmed. The mutation below is an ordinary prepared Store create.
  const mutator = f.store({ operationContext: boundary.operationContext });
  const requestId = randomUUID();
  boundary.state.armed = true;
  try {
    assert.throws(() => mutator.createTask({
      id: 'must-not-create-after-foreign-project', title: 'Refused identity mutation',
      role: ROLE, acceptance: 'No domain effects after a foreign HEAD identity.',
    }, { actor: ACTOR, requestId }), error => {
      reported = error;
      return error?.code === 'PROJECT_MISMATCH'
        && error.message === 'SQLite database identity differs.';
    });
    assert.ok(boundary.state.observed, 'The refusal must follow a durable registration.');
    assert.equal(readMarker.get('projectId')?.value, foreignProject);
  } catch (error) {
    primaryFailed = true;
    primary = error;
    throw error;
  } finally {
    boundary.state.armed = false;
    if (restoreProject) {
      try {
        f.raw.prepare('UPDATE meta SET value=? WHERE key=?').run(originalProject, 'projectId');
        assert.equal(readMarker.get('projectId')?.value, originalProject);
      } catch (restorationError) {
        if (primaryFailed) throw new AggregateError([primary, restorationError],
          'HEAD identity case failed and its exact owned project marker could not be restored.',
          { cause: primary });
        throw restorationError;
      }
    }
  }
  // A separate readonly client observes after restoration. The refused
  // mutator is not asked to recover, write again or clear an advisory ticket.
  assert.deepEqual(headRefusalDomainState(f), before);
  finishHeadRefusalEvidence(t, f, 'project-identity', boundary.state.observed, reported);
});

test('planned Store write retains its original deadline after durable registration', t => {
  const f = fixture(t);
  f.create('head-deadline-before');
  const before = headRefusalDomainState(f);
  let clock = 0;
  const original = createExecutionContext({ deadlineMs: 100 }, { now: () => clock });
  const boundary = atVisibleHeadRegistration(f, original, () => { clock = 100; });
  const mutator = f.store({ operationContext: boundary.operationContext });
  const requestId = randomUUID();
  let reported;
  boundary.state.armed = true;
  try {
    assert.throws(() => mutator.createTask({
      id: 'must-not-create-after-original-deadline', title: 'Refused expired mutation',
      role: ROLE, acceptance: 'The original execution budget covers fresh HEAD admission.',
    }, { actor: ACTOR, requestId }), error => {
      reported = error;
      return error?.code === 'RUN_DEADLINE_EXCEEDED'
        && error.message === 'The operation budget is exhausted. Inspect the same operation before starting more work.';
    });
    assert.ok(boundary.state.observed, 'The original budget must expire after durable registration.');
    assert.equal(clock, 100);
    assert.equal(original.remainingMs(), 0);
  } finally {
    boundary.state.armed = false;
    // Do not reset the clock, replace the context or retry the mutation.
  }
  assert.deepEqual(headRefusalDomainState(f), before);
  finishHeadRefusalEvidence(t, f, 'original-deadline', boundary.state.observed, reported);
});
