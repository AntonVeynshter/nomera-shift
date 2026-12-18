import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJSON, openStore } from '../src/store.mjs';

const ACTOR = { sessionUuid: 'af010001-1111-4111-8111-111111111111', name: 'Role ID fixture' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shift-store-role-id-'));
  const settings = { adapter: 'sqlite', dbPath: join(root, 'coordination.sqlite'), projectId: 'store-role-id' };
  const handles = [];
  t.after(() => {
    try { for (const store of handles) store.close(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
  });
  const open = options => {
    const store = openStore({ ...settings, ...options });
    handles.push(store);
    return store;
  };
  const store = open({ initialize: true });
  assert.equal(readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  return { store, open };
}

const input = values => ({
  id: 'role-id-' + randomUUID(), title: 'Preserve the exact task role',
  acceptance: 'Keep role IDs inside the existing role domain.', ...values,
});
const context = () => ({ actor: ACTOR, requestId: randomUUID() });

test('createTask rejects boundary whitespace and overlong roles without task, receipt or event effects', t => {
  const f = fixture(t);
  for (const role of [
    ' reviewer', 'reviewer ', '\treviewer', 'reviewer\n',
    '\u00a0reviewer', 'reviewer\u3000', 'a'.repeat(201), '🙂'.repeat(100) + 'x',
  ]) {
    const value = input({ role }), request = context();
    const events = f.store.events({ limit: 1000 }).items;
    assert.throws(() => f.store.createTask(value, request), { code: 'INVALID_INPUT' }, JSON.stringify(role));
    assert.throws(() => f.store.getTask(value.id), { code: 'TASK_NOT_FOUND' });
    assert.equal(f.store.getRequest(request.requestId), null);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, events);
  }
});

test('createTask preserves Unicode, internal whitespace, 200 UTF-16 units and omitted/null role defaults', t => {
  const f = fixture(t);
  const boundary = '🙂'.repeat(100);
  assert.equal(boundary.length, 200);
  for (const fields of [
    { role: 'review résumé' }, { role: 'role-ø\tnight shift' },
    { role: boundary }, {}, { role: null },
  ]) {
    const value = input(fields), original = structuredClone(value), request = context();
    const created = f.store.createTask(value, request);
    assert.equal(created.target.id, value.id);
    assert.equal(Object.hasOwn(created, 'task'), false);
    assert.equal(f.store.getTask(value.id).role, fields.role ?? null);
    const expected = { projectId: 'store-role-id', operation: 'create', targetId: null,
      actor: { ...ACTOR, role: null }, expectedRevision: null, assignmentId: null, input: original };
    assert.equal(created.digest, createHash('sha256').update(canonicalJSON(expected)).digest('hex'));
    assert.deepEqual(f.store.getRequest(request.requestId).result, created);
    assert.deepEqual(value, original, 'The accepted role is stored without normalization.');
  }
});

test('createTask resolves the original role before current authorization on both sides of receipt expiry', t => {
  const f = fixture(t), value = input({ role: 'review résumé' }), request = context();
  const first = f.store.createTask(value, request, { includeOutcome: true });
  assert.equal(first.replayed, false);
  const created = f.store.getTask(first.result.target.id);
  assert.equal(created.id, value.id);
  assert.equal(first.result.revision, created.revision);
  assert.equal(created.state, 'open');
  assert.equal(first.result.result.state, 'open');
  const claim = f.store.claimTask(created.id, {}, {
    ...context(), expectedRevision: created.revision,
    assignmentId: created.assignment?.id ?? null, assignmentGeneration: created.assignmentGeneration,
  });
  const current = f.store.getTask(created.id);
  assert.equal(claim.revision, current.revision);
  assert.equal(current.state, 'in_progress');
  assert.equal(current.revision, first.result.revision + 1);
  const receipt = f.store.getRequest(request.requestId);
  const events = f.store.events({ limit: 1000 }).items;
  // A TTL read is not a new admission. At the boundary the original creation
  // is permanent, but its short result must no longer be replayed.
  const expiry = Date.parse(first.result.expiresAt);
  assert.equal(expiry - Date.parse(first.result.at), 24 * 60 * 60 * 1000);
  let now = expiry - 1;
  const calls = { authorize: 0, clock: 0 };
  const replayOnly = f.open({
    authorize() { calls.authorize++; throw new Error('Replay must precede current authorization.'); },
    now() { calls.clock++; return now; },
  });
  assert.deepEqual(replayOnly.createTask(value, request, { includeOutcome: true }),
    { result: first.result, replayed: true });
  assert.throws(() => replayOnly.createTask({ ...value, role: 'different-role' }, request),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(calls.authorize, 0);
  assert.ok(calls.clock > 0, 'Check the receipt deadline before replay.');
  const beforeExpiry = calls.clock;
  now = expiry;
  assert.throws(() => replayOnly.createTask(value, request, { includeOutcome: true }), error =>
    error.code === 'ALREADY_COMMITTED' && error.details.committed.eventSeq === first.result.eventSeq &&
    error.details.currentRevision === current.revision && error.details.replayed === false);
  assert.throws(() => replayOnly.createTask({ ...value, role: 'different-role' }, request),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(calls.authorize, 0);
  assert.ok(calls.clock > beforeExpiry, 'Recheck expiry even on an identical request.');
  assert.deepEqual(f.store.getTask(created.id), current);
  assert.deepEqual(f.store.getRequest(request.requestId), receipt);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, events);
});
