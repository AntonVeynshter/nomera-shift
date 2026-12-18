import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from '../src/canonical-json.mjs';
import { shortReceiptFromLegacy } from '../src/sqlite-growth-import.mjs';
import { buildShortReceipt, isShortReceiptLive } from '../src/sqlite-short-receipt.mjs';
import { taskReceiptFacts, formatTaskReceipt } from '../src/task-receipt.mjs';
import { checkId, runIdFor } from '../src/lifecycle-internal.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { runCLI } from '../src/cli.mjs';

const actor = { sessionUuid: 'a1000001-1111-4111-8111-111111111111', name: 'Legacy run receipt fixture' };
const at = '2026-12-13T03:00:00.000Z', projectId = 'legacy-run-receipts';
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const input = runId => ({
  requestId: 'original-launch-request', digest: 'a'.repeat(64), operation: 'launch',
  actorId: actor.sessionUuid, projectId, target: { kind: 'task', id: 'legacy-task' },
  at, revision: 3, eventSeq: 17, result: { state: 'waiting', runId },
});

// A constructed legacy-compatible record, not a replay of a historical probe.
// The retained canonical bytes, snapshot and permanent event agree before compaction.
function legacyRecord(runId) {
  const grant = { runId, grantId: 'original-grant', attemptId: 'original-attempt',
    commandDigest: 'b'.repeat(64), assignmentId: 'original-assignment' };
  const task = { id: 'legacy-task', projectId, revision: 3, state: 'waiting',
    run: { runId, launchGrant: grant } };
  const request = { projectId, operation: 'launch', targetId: task.id, actor,
    expectedRevision: 2, assignmentId: grant.assignmentId, assignmentGeneration: 1,
    input: { reservation: { ...grant, state: 'reserved' } } };
  const requestCanonical = canonicalJson(request, { maxBytes: Number.MAX_SAFE_INTEGER });
  const receipt = { requestId: 'original-launch-request', digest: hash(requestCanonical),
    operation: 'launch', at, requestCanonical, result: { requestId: 'original-launch-request',
      eventSeq: 17, task } };
  const event = { seq: 17, id: 'original-launch-event', projectId, taskId: task.id,
    action: 'launch', at, actor, beforeRevision: 2, afterRevision: 3,
    details: { requestId: receipt.requestId, runId, grantId: grant.grantId,
      commandDigest: grant.commandDigest } };
  return { receipt, event, projectId };
}

test('legacy launch compaction preserves 200/201/1000-unit IDs, original identity and TTL', () => {
  const cases = ['r'.repeat(200), 'r'.repeat(201), 'r'.repeat(1000),
    '◆'.repeat(1000), '😀'.repeat(500), ' e\u0301' + 'r'.repeat(996)];
  for (const runId of cases) {
    const original = legacyRecord(runId), before = structuredClone(original);
    const compact = shortReceiptFromLegacy(original);
    assert.deepEqual(original, before, 'Migration must not rewrite its input.');
    assert.equal(compact.result.runId, runId);
    assert.equal(compact.requestId, original.receipt.requestId);
    assert.equal(compact.digest, original.receipt.digest);
    assert.equal(compact.eventSeq, original.event.seq);
    assert.equal(compact.revision, original.event.afterRevision);
    assert.equal(compact.at, at);
    assert.equal(compact.expiresAt, '2026-12-14T03:00:00.000Z');
    assert.equal(isShortReceiptLive(compact, '2026-12-14T02:59:59.999Z'), true);
    assert.equal(isShortReceiptLive(compact, compact.expiresAt), false);
    assert.ok(bytes(compact) <= 4096);
    assert.equal(Object.hasOwn(compact, 'task'), false);
    assert.equal(Object.hasOwn(compact, 'requestCanonical'), false);
    assert.equal(taskReceiptFacts(compact, { requestId: compact.requestId,
      taskId: 'legacy-task', actorId: actor.sessionUuid, projectId, operation: 'launch' }).result.runId, runId);
  }
});

test('task receipt reader recognizes long retained run IDs independently of its writer', () => {
  const short = buildShortReceipt(input('r'.repeat(200)));
  const runId = '😀'.repeat(500);
  const saved = { ...short, result: { ...short.result, runId } };
  const facts = taskReceiptFacts(saved);
  assert.equal(facts?.result.runId, runId);
  let detailCalls = 0, whole;
  const value = { ok: true, requestId: saved.requestId, taskId: saved.target.id,
    revision: saved.revision, eventSeq: saved.eventSeq, result: saved.result,
    committed: true, replayed: true };
  const output = formatTaskReceipt(value, { receipt: saved, maxBytes: 2048,
    writeDetail(original) { detailCalls++; whole = structuredClone(original); return 'details/legacy-run.json'; } });
  assert.ok(Buffer.byteLength(output, 'utf8') <= 2048);
  const projected = JSON.parse(output);
  assert.equal(projected.requestId, saved.requestId);
  assert.equal(projected.eventSeq, saved.eventSeq);
  assert.equal(projected.committed, true);
  assert.equal(projected.replayed, true);
  assert.equal(detailCalls, 1);
  assert.equal(whole.result.runId, runId);
  assert.deepEqual(projected.result, { detailRef: 'details/legacy-run.json', jsonPointer: '/result' });
});

test('run-ID-specific length preserves Unicode refusals and all other receipt ID bounds', () => {
  for (const runId of ['r'.repeat(1001), '😀'.repeat(500) + 'x', '\ud800', '\udc00', '   ']) {
    assert.throws(() => buildShortReceipt(input(runId)),
      error => error.code === 'INVALID_INPUT' && error.details.field === 'result.runId');
    const saved = buildShortReceipt(input('valid'));
    saved.result.runId = runId;
    assert.equal(taskReceiptFacts(saved), null);
  }
  for (const key of ['assignmentId', 'commentId', 'questionId', 'grantId', 'attemptId']) {
    assert.throws(() => buildShortReceipt({ ...input('r'.repeat(1000)),
      result: { runId: 'r'.repeat(1000), [key]: 'x'.repeat(201) } }),
    error => error.code === 'INVALID_INPUT' && error.details.field === 'result.' + key);
    const saved = buildShortReceipt(input('valid'));
    saved.result[key] = 'x'.repeat(201);
    assert.equal(taskReceiptFacts(saved), null);
  }
  assert.throws(() => buildShortReceipt({ ...input('r'.repeat(1000)), requestId: 'x'.repeat(201) }),
    error => error.code === 'INVALID_INPUT' && error.details.field === 'requestId');
  checkId('a'.repeat(128), 'attemptId');
  assert.equal(runIdFor('project', 'a'.repeat(128)).length, 68);
  assert.throws(() => runIdFor('project', 'a'.repeat(129)), { code: 'RUN_INPUT_INVALID' });
});

test('long run IDs select the 4 KiB class but never escape the serialized byte budget', () => {
  // Escaped controls count by UTF-8 JSON bytes, not by their UTF-16 input length.
  const allowed = buildShortReceipt(input('\u0000'.repeat(500)));
  assert.ok(bytes(allowed) > 2048 && bytes(allowed) <= 4096);
  assert.throws(() => buildShortReceipt(input('\u0000'.repeat(1000))),
    error => error.code === 'RECEIPT_TOO_LARGE' && error.details.limit === 4096
      && error.details.bytes > 4096);
  const short = input('r'.repeat(64));
  short.result = { ...short.result, assignmentId: '◆'.repeat(64),
    commentId: '◆'.repeat(64), questionId: '◆'.repeat(64), grantId: '◆'.repeat(64),
    status: '\u0000'.repeat(200) };
  assert.throws(() => buildShortReceipt(short),
    error => error.code === 'RECEIPT_TOO_LARGE' && error.details.limit === 2048);
});

for (const length of [201, 1000]) {
  test('native launch admission and ordinary CLI release/replay retain a ' + length + '-unit run ID', async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-legacy-run-receipt-')));
    const profile = initializeProject(root, { id: projectId });
    const store = openStore({ ...taskStoreOptions(profile), initialize: true,
      authorize: () => true, verifyLaunch: () => true });
    t.after(() => {
      try { store.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
      assert.equal(fs.existsSync(root), false);
    });
    const context = task => ({ actor, requestId: randomUUID(), ...(task ? {
      expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
    const id = 'native-legacy-task', runId = 'r'.repeat(length);
    store.createTask({ id, title: 'Retain the admitted run identity', resource: 'fixture-resource',
      acceptance: 'Preserve the original receipt.' }, context());
    store.claimTask(id, {}, context(store.getTask(id)));
    const task = store.getTask(id);
    const reservation = { projectId, taskId: id, taskRevision: task.revision,
      assignmentId: task.assignment.id, initiatingSessionId: actor.sessionUuid,
      resourceId: task.resource, state: 'reserved', runId, attemptId: 'fixture-attempt',
      commandRef: 'fixture-command.json', commandDigest: 'b'.repeat(64),
      shiftVersion: 'fixture-version', receiptRef: 'fixture-receipt.json' };
    // This trusted test seam admits only a record. No command or payload is started.
    const launch = store.authorizeLaunchTask(id, { reservation }, context(task));
    assert.equal(launch.result.runId, runId);
    assert.equal(store.getRequest(launch.requestId).result.result.runId, runId);
    const linked = store.getTask(id), requestId = randomUUID();
    const args = ['task', 'release', id, '--project', root,
      '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', requestId,
      '--revision', String(linked.revision), '--assignment', linked.assignment.id,
      '--generation', String(linked.assignmentGeneration),
      '--reason', 'Hand back the recorded task.', '--next', 'Observe the retained operation.'];
    const first = await runCLI(args, { cwd: root, env: {} });
    assert.equal(first.exitCode, 0, first.output);
    const reply = JSON.parse(first.output);
    assert.equal(reply.ok, true);
    assert.equal(reply.committed, true);
    assert.equal(reply.replayed, false);
    assert.equal(reply.result.runId, runId);
    const retained = store.getRequest(requestId), events = store.events({ limit: 1000 }).items;
    assert.equal(reply.requestId, requestId);
    assert.equal(reply.eventSeq, retained.result.eventSeq);
    assert.equal(reply.revision, retained.result.revision);
    assert.equal(store.getTask(id).run.runId, runId);
    const again = await runCLI(args, { cwd: root, env: {} });
    assert.equal(again.exitCode, 0, again.output);
    const replay = JSON.parse(again.output);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, reply.result);
    assert.equal(replay.eventSeq, reply.eventSeq);
    assert.equal(replay.revision, reply.revision);
    assert.deepEqual(store.getRequest(requestId), retained);
    assert.deepEqual(store.events({ limit: 1000 }).items, events);
  });
}
