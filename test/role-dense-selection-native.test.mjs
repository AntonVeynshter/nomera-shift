import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, openStore, readRoleContext, readRolePolicy } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { buildShortReceipt } from '../src/sqlite-short-receipt.mjs';
import { recommendRoleTask, roleJoinClaimInput, summarizeRoles } from '../src/roles.mjs';

const PROJECT = 'selected-idle-native-fixture';
const NOW = Date.UTC(2026, 11, 10, 12);
const ACTOR = { sessionUuid: 'fab42ad1-b1d2-4c14-8ead-112ad143e8f2', name: 'Selected idle caller', role: null };
const OTHER = { sessionUuid: '394c0448-80ca-41ce-bd3b-788b45b8ba22', name: 'Other holder', role: null };
const ROLES = [
  { id: 'wanted', capacity: 3, criticality: 'normal' },
  { id: 'other', capacity: 3, criticality: 'critical' },
];
const sorted = values => [...values].sort();
const bodyMarker = id => 'NATIVE_IDLE_HISTORY[' + id + ']';
const sha = value => createHash('sha256').update(value).digest('hex');

// The trusted native commit fixture and StatementSync observation are adapted
// from test/sqlite-projection.test.mjs. There is no CLI/profile
// adapter, mocked store snapshot, direct SQL write or private test helper.
function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-selected-idle-native-')));
  const options = { dbPath: join(root, 'coordination.sqlite'), projectId: PROJECT, now: () => NOW };
  let client;
  t.after(() => {
    const errors = [];
    try { client?.close(); } catch (error) { errors.push(error); }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      assert.equal(existsSync(root), false);
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Selected-idle fixture cleanup failed.');
  });
  client = createSqliteClient(options);
  client.call('init');
  return { client, options };
}

function writeTask(f, id, patch = {}) {
  const snapshot = f.client.call('snapshot');
  const previous = snapshot.tasks.find(entry => entry.task.id === id);
  const old = previous?.task ?? null;
  const eventSeq = snapshot.ledger.seq + 1;
  const at = new Date(NOW + eventSeq * 1000).toISOString();
  const task = {
    id, projectId: PROJECT, revision: 1, title: 'Native scope ' + id, state: 'open',
    priority: 2, role: null, resource: null, dependencies: [],
    acceptance: { criterion: 'Retain the complete selected native card.', requiresAuthorAcceptance: false },
    source: 'fixture://native-selected-idle', assignmentGeneration: 0, assignment: null,
    comments: [{ id: 'note-' + id, kind: 'note',
      text: bodyMarker(id) + ':' + 'x'.repeat(2048), author: ACTOR, createdAt: at,
      readBy: [], resolved: null, resolution: null }],
    run: null,
    runHistory: [{ runId: 'old-' + id, state: 'completed',
      receiptRef: 'fixture://old/' + id, evidence: { body: bodyMarker(id) } }],
    blocker: null, nextAction: '', lastConfirmed: null, lastVerified: null,
    evidence: null, authorAcceptance: null, createdAt: at, updatedAt: at,
    ...(old ? structuredClone(old) : {}), ...structuredClone(patch),
    revision: old ? old.revision + 1 : 1, updatedAt: at,
  };
  const requestId = randomUUID(), operation = old ? 'comment' : 'create';
  const request = {
    projectId: PROJECT, operation, targetId: old ? id : null, actor: ACTOR,
    expectedRevision: old?.revision ?? null, assignmentId: old?.assignment?.id ?? null,
    input: { id, patch: structuredClone(patch) },
  };
  const requestCanonical = canonicalJSON(request), digest = sha(requestCanonical);
  const effects = { state: task.state, assignmentGeneration: task.assignmentGeneration };
  if (task.assignment) Object.assign(effects, {
    assignmentId: task.assignment.id, renewalNumber: task.assignment.renewalNumber,
    expiresAt: task.assignment.expiresAt,
  });
  const result = buildShortReceipt({
    requestId, digest, operation, actorId: ACTOR.sessionUuid, projectId: PROJECT,
    target: { kind: 'task', id }, at, revision: task.revision, eventSeq, result: effects,
  });
  const committed = f.client.call('commit', {
    expectedLedger: structuredClone(snapshot.ledger),
    target: { id, expectedNativeRevision: previous?.nativeRevision ?? null, task },
    readGuards: [], resourceChanges: [],
    event: {
      seq: eventSeq, id: randomUUID(), projectId: PROJECT, taskId: id, action: operation,
      at, actor: ACTOR, beforeRevision: old?.revision ?? 0, afterRevision: task.revision,
      details: {
        requestId, stateBefore: old?.state ?? null, stateAfter: task.state,
        assignmentBefore: old?.assignment?.id ?? null, assignmentAfter: task.assignment?.id ?? null,
      },
    },
    receipt: { requestId, digest, operation, at, requestCanonical, result },
  });
  assert.equal(committed.replayed, false);
  assert.deepEqual(committed.result, result);
  return f.client.call('getTask', { taskId: id }).task;
}

function heldTask(f, id, role, patch = {}, holder = ACTOR) {
  return writeTask(f, id, {
    role, state: 'in_progress', assignmentGeneration: 1,
    assignment: { id: 'held-' + id, generation: 1, renewalNumber: 2, holder,
      claimedAt: new Date(NOW - 5000).toISOString(), expiresAt: new Date(NOW + 60000).toISOString() },
    ...patch,
  });
}

// Observe values returned by the real native statements and parses performed by
// the real reader. The observer never supplies or rewrites a row or snapshot.
// Its own parsing uses the saved parser so it cannot manufacture reader parses.
function observeSqliteRead(taskIds, operation) {
  const prepare = DatabaseSync.prototype.prepare, parse = JSON.parse;
  const trace = { statements: [], fullTaskIds: [], fullTaskBytes: 0,
    returnedBodyIds: new Set(), parsedBodyIds: new Set() };
  function mark(text, target) {
    for (const id of taskIds) if (text.includes(bodyMarker(id))) target.add(id);
  }
  function record(value) {
    if (typeof value === 'string') {
      mark(value, trace.returnedBodyIds);
      if (value.startsWith('{')) {
        let object;
        try { object = Reflect.apply(parse, JSON, [value]); } catch { return; }
        if (object && typeof object.id === 'string' && object.projectId === PROJECT &&
          Object.hasOwn(object, 'comments') && Object.hasOwn(object, 'runHistory')) {
          trace.fullTaskIds.push(object.id);
          trace.fullTaskBytes += Buffer.byteLength(value, 'utf8');
        }
      }
    } else if (Array.isArray(value)) {
      for (const item of value) record(item);
    } else if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) {
      for (const item of Object.values(value)) record(item);
    }
  }
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    return new Proxy(statement, {
      get(target, property) {
        const member = target[property];
        if (property === 'all' || property === 'get') return (...parameters) => {
          const value = Reflect.apply(member, target, parameters);
          trace.statements.push(sql);
          record(value);
          return value;
        };
        if (property === 'iterate') return (...parameters) => {
          const iterator = Reflect.apply(member, target, parameters);
          trace.statements.push(sql);
          return (function* () {
            for (const value of iterator) { record(value); yield value; }
          })();
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  JSON.parse = function (text, ...args) {
    if (typeof text === 'string') mark(text, trace.parsedBodyIds);
    return Reflect.apply(parse, this, [text, ...args]);
  };
  try { return { value: operation(), trace }; }
  finally { JSON.parse = parse; DatabaseSync.prototype.prepare = prepare; }
}

function inspectContext(f, { scope, resource, hydrated, admitted }) {
  const before = f.client.call('export');
  const cards = before.tasks.map(entry => entry.task);
  const byId = new Map(cards.map(task => [task.id, task]));
  const authorized = new Set();
  const filters = {
    actor: { ...ACTOR, sessionUuid: ACTOR.sessionUuid.toUpperCase() },
    includeExpired: true, continuationInput: roleJoinClaimInput(),
    ...(scope === undefined ? {} : { continuationRole: scope }),
    ...(resource === undefined ? {} : { resource }),
  };
  const options = {
    ...f.options, rolePolicies: Object.fromEntries(ROLES.map(role => [role.id, role])),
    authorize({ action, task, actor, input, projectId }) {
      assert.equal(action, 'claim');
      assert.equal(projectId, PROJECT);
      assert.deepEqual(actor, ACTOR, 'The hook must receive the normalized requesting actor.');
      assert.deepEqual(input, filters.continuationInput);
      assert.ok(admitted.includes(task.id), 'Unrelated holders and retained runs are not idle admissions.');
      assert.deepEqual(task, byId.get(task.id), 'Admission must inspect the complete current native card.');
      assert.equal(task.assignment.holder.sessionUuid, ACTOR.sessionUuid);
      authorized.add(task.id);
      return true;
    },
  };
  // Hold the candidate queue IDs constant: it is continuationRole, not queue
  // selection alone, that narrows the own-idle hydration/admission contract.
  const observed = observeSqliteRead(cards.map(task => task.id),
    () => readRoleContext(options, ['wanted'], filters));
  const { value, trace } = observed;
  assert.deepEqual(f.client.call('export'), before,
    'Advice must not change tasks, events, fingerprints, receipts, policy or ledger authority.');
  assert.ok(trace.statements.length > 0, 'The observation must come from actual SQLite reads.');
  assert.deepEqual(sorted(new Set(trace.fullTaskIds)), sorted(hydrated));
  assert.deepEqual(sorted(trace.returnedBodyIds), sorted(hydrated),
    'Only the required historical bodies may cross the SQLite row boundary.');
  assert.deepEqual(sorted(trace.parsedBodyIds), sorted(hydrated),
    'The real reader must parse required bodies and leave unrelated histories unread.');
  if (hydrated.length) assert.ok(trace.fullTaskBytes > 0);
  else assert.equal(trace.fullTaskBytes, 0);
  assert.deepEqual(sorted(authorized), sorted(admitted));
  assert.equal(value.continuationAdmission.actorId, ACTOR.sessionUuid);
  assert.deepEqual(sorted(value.continuationAdmission.taskIds), sorted(admitted));
  assert.deepEqual(value.candidates.map(candidate => candidate.roleId), ['wanted']);

  const held = cards.filter(task => task.assignment !== null);
  assert.deepEqual(sorted(value.tasks.filter(task => task.assignment !== null).map(task => task.id)),
    sorted(held.map(task => task.id)), 'Every other-role held row must remain in coverage.');
  for (const task of held) {
    const actual = value.tasks.find(row => row.id === task.id);
    assert.equal(actual.role, task.role);
    assert.equal(actual.state, task.state);
    assert.deepEqual(actual.assignment, task.assignment, 'Coverage retains the complete current lease material.');
    if (hydrated.includes(task.id)) assert.deepEqual(actual, task);
    else {
      assert.equal(Object.hasOwn(actual, 'comments'), false);
      assert.equal(Object.hasOwn(actual, 'runHistory'), false);
    }
  }
  const knownRoles = rows => rows.filter(row => ROLES.some(role => role.id === row.id));
  assert.deepEqual(
    knownRoles(summarizeRoles(value.tasks, ROLES, { actor: ACTOR, now: NOW })),
    knownRoles(summarizeRoles(cards, ROLES, { actor: ACTOR, now: NOW })),
    'Other-role counts and holder coverage must equal the full native rows.');
  return value;
}

test('native explicit role selections require dense raw IDs on all context and policy routes', t => {
  const f = fixture(t), options = { ...f.options, readOnly: true };
  const before = f.client.call('export');
  assert.equal(before.tasks.length, 0, 'This input-validation control uses the actual empty native fixture.');
  const reader = openStore(options);
  try {
    const exact = [
      'working role ø',
      'Working role ø',
      '\uD83D\uDE89'.repeat(100), 'e\u0301', '\u00e9',
    ];
    const max = Array.from({ length: 1000 }, (_, n) => 'r' + n);
    const invalid = {
      leading: ['\u00a0role'], trailing: ['role\n'], hole: Array(1), mixed: ['role', , 'peer'],
      duplicate: ['role', 'role'], long: [exact[2] + 'x'], tooMany: [...max, 'overflow'],
    };
    assert.equal(exact[2].length, 200);
    assert.equal(Object.hasOwn(invalid.hole, 0), false);
    assert.equal(Object.hasOwn(invalid.mixed, 1), false);
    const routes = [
      ['getRoleContext', ids => reader.getRoleContext(ids), true],
      ['readRoleContext', ids => readRoleContext(options, ids), true],
      ['getRolePolicy', ids => reader.getRolePolicy({ roleIds: ids }), false],
      ['readRolePolicy', ids => readRolePolicy(options, { roleIds: ids }), false],
    ];
    for (const [route, read, contextRoute] of routes) {
      for (const [name, ids] of Object.entries(invalid)) {
        assert.throws(() => read(ids), { code: 'INVALID_INPUT' },
          route + ' must reject the original ' + name + ' selector with the typed input error.');
        assert.deepEqual(f.client.call('export'), before,
          route + '/' + name + ' must preserve the entire native authority after rejection.');
      }
      for (const [name, ids] of [['empty', []], ['exact', exact], ['maximum', max]]) {
        const selected = read(ids);
        if (contextRoute) {
          assert.deepEqual(selected.candidates.map(row => row.roleId), ids,
            route + '/' + name + ' must retain the exact requested ID sequence and spelling.');
          assert.ok(selected.candidates.every(row => row.task === null));
          assert.deepEqual(selected.tasks, []);
        } else {
          // The initialized fixture has no durable role-policy rows. Selection
          // validates raw IDs but cannot manufacture a registry from them.
          assert.deepEqual(selected.roles, []);
        }
        assert.deepEqual(f.client.call('export'), before,
          route + '/' + name + ' must preserve tasks, policy, events, receipts and ledger authority.');
      }
    }
  } finally { reader.close(); }
});
