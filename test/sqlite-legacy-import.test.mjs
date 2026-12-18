import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importStore } from '../src/sqlite-import.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { openStore } from '../src/store.mjs';

// Captured from an isolated legacy store with the session identity anonymized.
// The old Store API persisted create/claim/comment/wait/resume/create records.
// The run is an inert unit-fixture record; no external command was launched.
// Running this test needs only the portable JSON and in-process SQLite.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/beads-export-v1.json', import.meta.url), 'utf8'));
// The captured receipts must not age according to the day these tests run.
// Do not shift the original request, event or draft assignment by even one ms.
const fixtureNow = () => Date.parse(fixture.events.at(-1).at) + 1000;
const expectedV2 = {
  ...fixture, format: 'shift.sqlite-export.v2',
  rolePolicy: { projectId: fixture.projectId, header: null, roles: [] },
};
const expectedModernExport = {
  ...expectedV2, format: 'shift.sqlite-export.v5',
  tasks: expectedV2.tasks.map(({ task, nativeRevision }) => ({
    nativeRevision, task: task.assignment ? { ...task, assignment: { ...task.assignment, renewalNumber: 0 } } : task,
  })),
  requestEvents: fixture.events.map(({ seq: eventSeq, at, actor, details: { requestId } }) => {
    const { digest, operation } = fixture.receipts.find(item => item.requestId === requestId);
    return { requestId, digest, operation, actorId: actor.sessionUuid, at, eventSeq };
  }),
  receipts: fixture.receipts.map(({ requestId, digest, operation, at, request, result: { task, eventSeq } }) => {
    const result = { state: task.state };
    if (operation === 'claim') Object.assign(result, {
      assignmentId: task.assignment.id, assignmentGeneration: task.assignment.generation, expiresAt: task.assignment.expiresAt,
    });
    if (operation === 'comment') result.commentId = fixture.events[eventSeq - 1].details.commentId;
    if (operation === 'wait' || operation === 'resume') result.runId = task.run.runId;
    return { requestId, digest, operation, actorId: request.actor.sessionUuid,
      projectId: fixture.projectId, target: { kind: 'task', id: task.id },
      at, expiresAt: new Date(Date.parse(at) + 86400000).toISOString(), revision: task.revision, eventSeq, result };
  }),
};

function expectedReceipt(requestId) {
  const result = expectedModernExport.receipts.find(item => item.requestId === requestId);
  const { digest, operation, at, expiresAt } = result;
  return { requestId, digest, operation, at, expiresAt, result };
}
const by = key => (a, b) => String(key(a)).localeCompare(String(key(b)));
const sortedExport = data => ({
  ...data,
  tasks: [...data.tasks].sort(by(entry => entry.task.id)),
  resources: [...data.resources].sort(by(entry => entry.resourceId)),
  receipts: [...data.receipts].sort(by(receipt => receipt.requestId)),
});

test('imports a real Beads export and preserves historical receipts without a helper', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shift-legacy-import-'));
  const dbPath = join(dir, 'coordination.sqlite');
  const projectId = fixture.projectId;
  let client;
  let store;
  t.after(() => {
    store?.close();
    client?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  client = createSqliteClient({ dbPath, projectId, now: fixtureNow });
  assert.deepEqual(importStore({ dbPath, projectId, data: fixture, client }), { projectId, imported: true });
  assert.deepEqual(sortedExport(client.call('export')), sortedExport(expectedModernExport));
  client.close(); client = null;

  const original = fixture.tasks.find(entry => entry.task.id === 'fixture-legacy-task-a').task;
  assert.equal(original.assignmentGeneration, 1);
  assert.equal(original.assignment.generation, 1);
  assert.equal(original.assignment.holder.sessionUuid, 'fce3a967-b177-4bfa-bacf-778a21ed9cdd');
  assert.ok(Date.parse(original.assignment.expiresAt) > Date.parse(original.assignment.claimedAt));
  assert.equal(original.run.state, 'completed');
  assert.equal(original.lastConfirmed.action, 'operation_completed');
  assert.equal(original.lastConfirmed.runId, original.run.runId);
  assert.equal(original.comments.length, 1);

  const imported = expectedModernExport.tasks.find(entry => entry.task.id === original.id).task;
  assert.equal(Object.hasOwn(original.assignment, 'renewalNumber'), false);
  store = openStore({ dbPath, projectId, now: fixtureNow });
  assert.deepEqual(store.getTask(original.id), imported);
  assert.deepEqual(store.events({ afterSeq: 0, limit: 100 }).items, fixture.events);
  assert.deepEqual(fixture.events.map(event => event.seq), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(fixture.events.map(event => event.action), ['create', 'claim', 'comment', 'wait', 'resume', 'create']);
  for (const receipt of fixture.receipts) {
    assert.deepEqual(JSON.parse(receipt.requestCanonical), receipt.request);
    const stored = store.getRequest(receipt.requestId);
    assert.deepEqual(stored, expectedReceipt(receipt.requestId));
    assert.equal(Object.hasOwn(stored, 'request'), false);
    assert.equal(Object.hasOwn(stored.result, 'task'), false);
    assert.ok(Buffer.byteLength(JSON.stringify(stored.result), 'utf8') <= 2048);
  }

  const receipt = fixture.receipts.find(item => item.requestId === 'fixture-comment-a');
  const request = receipt.request;
  const replay = store.commentTask(request.targetId, request.input, {
    requestId: receipt.requestId, actor: request.actor,
    expectedRevision: request.expectedRevision, assignmentId: request.assignmentId,
  }, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, expectedReceipt(receipt.requestId).result);
  assert.ok(replay.result.revision < original.revision);
  assert.deepEqual(store.getTask(original.id), imported);
  assert.equal(store.events({ afterSeq: 0, limit: 100 }).items.length, 6);

  // The actual imported claim predates the context-generation field. Its
  // immutable envelope must replay before fresh ownership admission.
  const legacyClaim = fixture.receipts.find(item => item.request.operation === 'claim');
  assert.ok(legacyClaim);
  assert.equal(Object.hasOwn(legacyClaim.request, 'assignmentGeneration'), false);
  const legacyRequest = legacyClaim.request;
  const claimReplay = store.claimTask(legacyRequest.targetId, legacyRequest.input, {
    requestId: legacyClaim.requestId, actor: legacyRequest.actor,
    expectedRevision: legacyRequest.expectedRevision, assignmentId: legacyRequest.assignmentId,
  }, { includeOutcome: true });
  assert.equal(claimReplay.replayed, true);
  assert.deepEqual(claimReplay.result, expectedReceipt(legacyClaim.requestId).result);
  assert.deepEqual(store.getTask(original.id), imported);
  assert.equal(store.events({ afterSeq: 0, limit: 100 }).items.length, 6);
  assert.deepEqual(store.getRequest(legacyClaim.requestId), expectedReceipt(legacyClaim.requestId));

  const next = store.commentTask(original.id, { text: 'SQLite continuation after real legacy import.' }, {
    requestId: 'fixture-sqlite-continuation', actor: request.actor,
    expectedRevision: original.revision, assignmentId: original.assignment.id,
    assignmentGeneration: original.assignmentGeneration,
  });
  assert.equal(next.eventSeq, fixture.ledger.seq + 1);
  assert.equal(next.revision, original.revision + 1);
  assert.equal(next.target.id, original.id);
  const continued = store.getTask(next.target.id);
  assert.equal(continued.revision, next.revision);
  assert.deepEqual(continued.assignment, imported.assignment);
  assert.deepEqual(continued.run, original.run);
  assert.deepEqual(continued.lastConfirmed, original.lastConfirmed);
  assert.equal(continued.comments.length, 2);
  assert.equal(continued.comments.at(-1).id, next.result.commentId);
});

test('public import preserves permanent legacy proof without resurrecting expired short replies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shift-legacy-event-only-'));
  const dbPath = join(dir, 'coordination.sqlite');
  const projectId = fixture.projectId;
  const afterExpiry = () => fixtureNow() + 86400000;
  const sourcePath = join(dir, 'aged.sqlite');
  const source = createSqliteClient({ dbPath: sourcePath, projectId, now: afterExpiry });
  let data;
  let store;
  t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
  try {
    assert.deepEqual(importStore({ dbPath: sourcePath, projectId, data: fixture, client: source }),
      { projectId, imported: true });
    data = source.call('export');
    assert.deepEqual(sortedExport(data), sortedExport({ ...expectedModernExport, receipts: [] }));
  } finally { source.close(); }
  // Preserve the historical v3 input after checking the current export above.
  data = { ...data, format: 'shift.sqlite-export.v3' };
  // No injected client: use the public constructor and a valid post-cleanup v3 document.
  assert.deepEqual(importStore({ dbPath, projectId, data }), { projectId, imported: true });
  assert.deepEqual(importStore({ dbPath, projectId, data }), { projectId, imported: false });
  store = openStore({ dbPath, projectId, now: afterExpiry });
  const { request, requestId, digest, result } = fixture.receipts.find(item => item.operation === 'comment');
  const proof = store.getRequestEvidence(requestId);
  assert.equal(proof.receipt, null);
  assert.equal(proof.journalChecked, true);
  assert.equal(proof.committed.source, 'event');
  assert.throws(() => store.getRequest(requestId), { code: 'ALREADY_COMMITTED' });
  const current = data.tasks.find(entry => entry.task.id === request.targetId).task;
  const context = { requestId, actor: request.actor, expectedRevision: request.expectedRevision,
    assignmentId: request.assignmentId };
  assert.throws(() => store.commentTask(request.targetId, request.input, context), error =>
    error.code === 'ALREADY_COMMITTED' && error.details.replayed === false &&
    error.details.currentRevision === current.revision && error.details.committed.eventSeq === result.eventSeq &&
    error.details.committed.digest === digest && error.details.committed.revision === result.task.revision);
  assert.throws(() => store.commentTask(request.targetId, { ...request.input, text: 'Changed' }, context),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(store.getRequestEvidence(requestId), proof);
  assert.deepEqual(store.getTask(request.targetId), current);
  assert.deepEqual(store.events({ afterSeq: 0, limit: 100 }).items, fixture.events);
});

test('import restores validated canonical requests without rewriting reordered input or historical replay', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shift-legacy-canonical-'));
  const dbPath = join(dir, 'coordination.sqlite');
  const projectId = fixture.projectId;
  const input = structuredClone(fixture);
  const canonicalById = new Map(fixture.receipts.map(receipt => [receipt.requestId, receipt.requestCanonical]));
  input.receipts.reverse();
  for (const receipt of input.receipts) {
    delete receipt.requestCanonical;
    receipt.request = Object.fromEntries(Object.entries(receipt.request).reverse());
    assert.notEqual(JSON.stringify(receipt.request), canonicalById.get(receipt.requestId));
  }
  const originalInput = structuredClone(input);
  let client = createSqliteClient({ dbPath, projectId, now: fixtureNow });
  let store;
  t.after(() => {
    store?.close();
    client?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let imports = 0;
  const target = {
    call(operation, { data }) {
      imports++;
      assert.equal(operation, 'import');
      assert.notEqual(data, input);
      assert.notEqual(data.tasks[0].task, input.tasks[0].task);
      assert.notEqual(data.events[0], input.events[0]);
      assert.notEqual(data.receipts[0].request, input.receipts[0].request);
      assert.deepEqual(data.receipts.map(receipt => receipt.requestId),
        input.receipts.map(receipt => receipt.requestId), 'Keep the supplied receipt order.');
      assert.deepEqual(data, {
        ...input,
        receipts: input.receipts.map(receipt => ({
          ...receipt, requestCanonical: canonicalById.get(receipt.requestId),
        })),
      });
      return client.call(operation, { data });
    },
  };
  assert.deepEqual(importStore({ dbPath, projectId, data: input, client: target }),
    { projectId, imported: true });
  assert.equal(imports, 1);
  assert.deepEqual(input, originalInput, 'Normalization must not mutate the caller document.');
  assert.deepEqual(sortedExport(client.call('export')), sortedExport(expectedModernExport));
  assert.deepEqual(importStore({ dbPath, projectId, data: input }),
    { projectId, imported: false }, 'The same normalized import is still idempotent.');
  client.close(); client = null;

  const receipt = fixture.receipts.find(item => item.requestId === 'fixture-comment-a');
  const request = receipt.request;
  const current = expectedModernExport.tasks.find(entry => entry.task.id === request.targetId).task;
  store = openStore({ dbPath, projectId, now: fixtureNow });
  const replay = store.commentTask(request.targetId, request.input, {
    requestId: receipt.requestId, actor: request.actor,
    expectedRevision: request.expectedRevision, assignmentId: request.assignmentId,
  }, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, expectedReceipt(receipt.requestId).result);
  assert.deepEqual(store.getTask(current.id), current);
  assert.deepEqual(store.events({ afterSeq: 0, limit: 100 }).items, fixture.events);
  assert.deepEqual(input, originalInput);
});

test('legacy import rejects current task revisions that disagree with the latest retained history', async t => {
  for (const revision of [1, 6]) {
    await t.test('current task revision ' + revision, t => {
      const data = structuredClone(fixture);
      const current = data.tasks.find(entry => entry.task.id === 'fixture-legacy-task-a').task;
      assert.equal(current.revision, 5);
      current.revision = revision;
      assert.deepEqual(data.events, fixture.events);
      assert.deepEqual(data.receipts, fixture.receipts);

      const directory = mkdtempSync(join(tmpdir(), 'shift-legacy-current-revision-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      assert.deepEqual(readdirSync(directory), []);

      assert.throws(() => importStore({
        dbPath: join(directory, 'coordination.sqlite'),
        projectId: fixture.projectId,
        data,
      }), { code: 'LEGACY_EXPORT_INVALID' });
      assert.deepEqual(readdirSync(directory), [], 'Invalid history must create no SQLite file or sidecars.');
    });
  }
});


test('portable import rejects invalid current assignment generations before destination effects', async t => {
  const invalid = [
    ['negative', -1], ['fractional', 0.5], ['unsafe', Number.MAX_SAFE_INTEGER + 1],
    ['string', '1'], ['null', null], ['missing', undefined],
  ];
  for (const original of [fixture, expectedV2, { ...expectedModernExport, format: 'shift.sqlite-export.v3' }]) {
    for (const field of ['task', 'assignment']) {
      for (const [label, value] of invalid) {
        await t.test(original.format + ' ' + field + ' generation ' + label, t => {
          const data = structuredClone(original);
          const task = data.tasks.find(entry => entry.task.id ===
            (field === 'task' ? 'fixture-legacy-task-b' : 'fixture-legacy-task-a')).task;
          const target = field === 'task' ? task : task.assignment;
          const key = field === 'task' ? 'assignmentGeneration' : 'generation';
          assert.ok(Number.isSafeInteger(target[key]) && target[key] >= 0);
          if (value === undefined) delete target[key];
          else target[key] = value;
          const unchanged = structuredClone(data);
          assert.deepEqual(data.events, original.events);
          assert.deepEqual(data.receipts, original.receipts);
          const directory = mkdtempSync(join(tmpdir(), 'shift-import-generation-'));
          t.after(() => rmSync(directory, { recursive: true, force: true }));
          assert.throws(() => importStore({
            dbPath: join(directory, 'coordination.sqlite'), projectId: data.projectId, data,
          }), { code: 'LEGACY_EXPORT_INVALID' });
          assert.deepEqual(readdirSync(directory), [], 'Invalid generation must create no database or sidecars.');
          assert.deepEqual(data, unchanged, 'Admission must not rewrite the caller document or history.');
        });
      }
    }
  }
});
