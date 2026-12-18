import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, StoreError } from '../src/store.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { formatTaskReceipt, projectCommittedRequest, committedTaskFacts, compactTaskFailure } from '../src/task-receipt.mjs';
import { buildShortReceipt, SHORT_RECEIPT_MAX_BYTES } from '../src/sqlite-short-receipt.mjs';

const actor = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Short receipt caller' };
const at = '2026-12-12T00:00:00.000Z', receiptExpiry = '2026-12-13T00:00:00.000Z';
const leaseExpiry = '2026-12-12T00:30:00.000Z';
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const operations = {
  comment: { method: 'commentTask', input: { text: 'Exact caller text.' },
    cli: ['--text', 'Exact caller text.'], result: { commentId: 'original-comment' } },
  edit: { method: 'editTask', input: { changes: { title: 'Edited through original fences.' } },
    cli: ['--changes', '{"title":"Edited through original fences."}'], result: { state: 'open' } },
  renew: { method: 'renewTask', input: { renewalNumber: 0, progress: 'Observed progress.', evidence: 'fixture:actual' },
    cli: ['--renewal-number', '0', '--progress', 'Observed progress.', '--evidence', 'fixture:actual'],
    result: { assignmentId: 'original-assignment', assignmentGeneration: 0, renewalNumber: 1, expiresAt: leaseExpiry } },
  review: { method: 'reviewTask', input: { decision: 'accepted', artifact: 'review.txt', reason: 'Read original source.' },
    cli: ['--decision', 'accepted', '--artifact', 'review.txt', '--reason', 'Read original source.'],
    result: { reviewRef: 'review:original-review-request', decision: 'accepted' } },
};

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-short-caller-')));
  const cleanup = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const profile = initializeProject(root, { id: 'short-receipt-caller', artifactRoots: ['.'] });
  const store = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  let task;
  try {
    const created = store.createTask({ id: 'original-task', title: 'Current task text is not receipt output.',
      acceptance: 'Inspect exact caller coordinates.' }, { actor, requestId: randomUUID() });
    task = store.getTask(created.task?.id ?? created.target.id);
  } finally { store.close(); }
  fs.writeFileSync(path.join(root, 'review.txt'), 'Original review artifact.\n');
  return { root, profile, task, cleanup };
}

function receipt(f, operation, requestId, result = operations[operation].result) {
  return {
    requestId, digest: '1'.repeat(64), operation: operation === 'review' ? 'technical_review' : operation,
    actorId: actor.sessionUuid, projectId: f.profile.projectId,
    target: { kind: 'task', id: f.task.id }, at, expiresAt: receiptExpiry,
    revision: f.task.revision + (operation === 'renew' ? 0 : 1),
    eventSeq: operation === 'renew' ? null : 41, result: structuredClone(result),
  };
}

// Only the service-return boundary is injected. Existing native caller suites
// continue to prove Store transitions, policy and durable review authority.
// This fixture does not implement renewal, replay intent, or a replacement Store.
function boundary(f, operation, saved, { closeFailure, dispatchFailure, lookupFailure, malformed, expire } = {}) {
  const counts = { opens: 0, closes: 0, dispatches: 0, taskReads: 0, requestReads: 0 };
  const contexts = [], outcomes = [];
  const factory = options => {
    counts.opens++;
    assert.equal(options.initialize, false);
    return {
      getTask(id) { counts.taskReads++; assert.equal(id, f.task.id); return structuredClone(f.task); },
      getRequest(id) {
        counts.requestReads++; assert.equal(id, saved.requestId);
        if (lookupFailure) throw lookupFailure;
        return null;
      },
      [operations[operation].method](id, input, context, control) {
        counts.dispatches++;
        assert.equal(id, f.task.id);
        assert.equal(context.requestId, saved.requestId);
        assert.equal(context.actor.sessionUuid, actor.sessionUuid);
        assert.equal(context.expectedRevision, f.task.revision);
        assert.deepEqual(control, { includeOutcome: true });
        if (operation === 'renew') {
          assert.equal(context.expectedRenewalNumber, 0);
          assert.equal(context.assignmentId, 'original-assignment');
          assert.equal(context.assignmentGeneration, 0);
        }
        contexts.push(structuredClone(context));
        if (dispatchFailure) throw dispatchFailure;
        const outcome = { result: structuredClone(saved), replayed: counts.dispatches > 1 };
        if (malformed) malformed(outcome);
        outcomes.push(structuredClone(outcome));
        expire?.();
        return outcome;
      },
      close() { counts.closes++; if (closeFailure) throw new StoreError('CLOSE_CONTROL', 'Original close failed.'); },
    };
  };
  return { counts, contexts, outcomes, factory };
}

function operand(f, operation, requestId) {
  return { taskId: f.task.id, requestId, expectedRevision: f.task.revision,
    assignmentId: operation === 'renew' ? 'original-assignment' : null,
    assignmentGeneration: 0, ...operations[operation].input };
}
function assertFacts(value, saved, { error = false, replayed = false } = {}) {
  assert.equal(value.ok, !error, JSON.stringify(value));
  assert.equal(value.requestId, saved.requestId);
  assert.equal(value.taskId, saved.target.id);
  assert.equal(value.revision, saved.revision);
  assert.equal(value.eventSeq, saved.eventSeq);
  assert.equal(value.committed, true);
  assert.equal(value.replayed, replayed);
  assert.deepEqual(value.result, saved.result);
  assert.equal(Object.hasOwn(value, 'task'), false, 'No current or historical task snapshot is fabricated.');
  if (saved.operation === 'renew') {
    assert.equal(value.result.renewalNumber, 1);
    assert.equal(value.result.expiresAt, leaseExpiry);
    assert.notEqual(value.result.expiresAt, receiptExpiry, 'Lease expiry is not technical receipt expiry.');
  }
}
async function cli(f, operation, saved, options = {}) {
  const b = boundary(f, operation, saved, options);
  const args = ['task', operation, f.task.id, '--project', f.root, '--agent-id', actor.sessionUuid,
    '--agent', actor.name, '--request-id', saved.requestId, '--revision', String(f.task.revision),
    ...(operation === 'renew' ? ['--assignment', 'original-assignment'] : operation === 'edit' ? ['--unassigned'] : []),
    '--generation', '0', ...operations[operation].cli];
  const response = await runCLI(args, { cwd: f.root, env: {}, openStore: b.factory,
    ...(options.operationContext ? { operationContext: options.operationContext } : {}) });
  assert.equal(response.output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048, response.output);
  assert.deepEqual([b.counts.opens, b.counts.closes, b.counts.dispatches], [1, 1, options.lookupFailure ? 0 : 1]);
  return { ...b, response, value: JSON.parse(response.output) };
}
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Short receipt MCP fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}
async function connect(f, operation, saved, era, options = {}) {
  const b = boundary(f, operation, saved, options);
  const detail = { factories: 0, writes: 0, values: [] };
  const server = createCallerBoundServer({ projectPath: f.root, actor, env: {}, taskStore: b.factory,
    ...(options.operationContext ? { createOperationContext: () => options.operationContext } : {}),
    ...(options.renderFailure ? { taskDetailWriter() {
      throw new StoreError('RENDER_CONTROL', 'Original output failed.');
    } } : options.detailFailure ? { taskDetailWriter() {
      detail.factories++;
      return original => {
        detail.writes++;
        detail.values.push(structuredClone(original));
        throw new StoreError('DETAIL_CONTROL', 'Original detail publication failed.');
      };
    } } : {}) });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair(), sent = [], frames = [], pending = new Map();
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'short-task-receipts', version: '1' }, { capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}) });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally { try { await bounded(serving.close()); } finally { await wire.close(); await serverWire.close(); } }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    if (pending.has(message.id)) { pending.get(message.id)(message); return; }
    return receive?.(message, ...rest);
  };
  return { ...b, detail, async call(id) {
    const start = frames.length, name = 'shift_tasks_' + operation.replaceAll('-', '_');
    const input = operand(f, operation, saved.requestId);
    let frame;
    if (id === undefined) {
      await bounded(client.callTool({ name, arguments: input }));
      const request = sent.findLast(value => value.method === 'tools/call');
      const responses = frames.slice(start).filter(value => value.id === request.id && value.result?.content);
      assert.equal(responses.length, 1);
      frame = responses[0];
    } else {
      const template = sent.findLast(value => value.method === 'tools/call');
      assert.ok(template);
      const answer = new Promise(resolve => pending.set(id, resolve));
      try { await wire.send({ ...structuredClone(template), id }); frame = await bounded(answer); }
      finally { pending.delete(id); }
      assert.equal(frame.id, id);
      assert.equal(frames.slice(start).filter(value => value.id === id).length, 1);
    }
    assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
    if (era === 'modern') assert.equal(frame.result.resultType, 'complete');
    const value = JSON.parse(frame.result.content[0].text);
    assert.equal(Boolean(frame.result.isError), value.ok === false);
    return value;
  } };
}

for (const operation of Object.keys(operations)) {
  test('task short receipts: CLI retains ' + operation + ' coordinates and native scalars', async t => {
    const f = fixture(t), saved = receipt(f, operation, randomUUID());
    const result = await cli(f, operation, saved);
    assert.equal(result.response.exitCode, 0);
    assertFacts(result.value, saved);
    if (operation === 'review') {
      assert.equal(result.value.reviewRef, saved.result.reviewRef);
      assert.equal(result.value.reviewDecision, saved.result.decision);
    }
  });
  test('task short receipts: CLI close failure retains ' + operation, async t => {
    const f = fixture(t), saved = receipt(f, operation, randomUUID());
    const result = await cli(f, operation, saved, { closeFailure: true });
    assert.equal(result.response.exitCode, 1);
    assertFacts(result.value, saved, { error: true });
    assert.equal(result.value.error.code, 'STORE_CLOSE_FAILED');
  });
  for (const era of ['legacy', 'modern']) {
    test('task short receipts: actual ' + era + ' SDK retains ' + operation + ' and historical replay', async t => {
      const f = fixture(t), saved = receipt(f, operation, randomUUID());
      const session = await connect(f, operation, saved, era);
      assertFacts(await session.call(), saved);
      const rpcId = 'Ｈ"\\'.repeat(40);
      assert.ok(Buffer.byteLength(JSON.stringify(rpcId), 'utf8') <= 512);
      assertFacts(await session.call(rpcId), saved, { replayed: true });
      assert.deepEqual([session.counts.opens, session.counts.closes, session.counts.dispatches], [2, 2, 2]);
    });
  }
}

for (const failure of ['renderFailure', 'closeFailure']) {
  test('task short receipts: MCP retains eventless renewal through ' + failure, async t => {
    const f = fixture(t), saved = receipt(f, 'renew', randomUUID());
    const session = await connect(f, 'renew', saved, 'modern', { [failure]: true });
    const value = await session.call();
    assertFacts(value, saved, { error: true });
    assert.equal(value.error.code, failure === 'closeFailure' ? 'STORE_CLOSE_FAILED' : 'RESULT_COMMITTED_OUTPUT_FAILED');
    if (failure === 'renderFailure') assert.equal(value.error.causeCode, 'RENDER_CONTROL');
    assert.equal(session.counts.dispatches, 1);
    assert.equal(session.counts.closes, 1);
  });
}

test('task short receipts: post-return deadline keeps original receipt coordinates', async t => {
  const f = fixture(t), saved = receipt(f, 'comment', randomUUID());
  let now = 0;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => now });
  const session = await connect(f, 'comment', saved, 'modern',
    { operationContext, expire: () => { now = 101; } });
  const value = await session.call();
  assertFacts(value, saved, { error: true });
  assert.equal(value.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
  assert.equal(value.error.causeCode, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(session.counts.closes, 1);
});

for (const [label, change] of [
  ['wrong target', value => { value.result.target.id = 'another-task'; }],
  ['non-renew eventless null', value => { value.result.eventSeq = null; }],
  ['wrong request', value => { value.result.requestId = 'another-request'; }],
  ['untrusted nested body', value => { value.result.result.task = { id: 'invented' }; }],
]) {
  test('task short receipts: MCP refuses ' + label + ' without inventing committed facts', async t => {
    const f = fixture(t), saved = receipt(f, 'comment', randomUUID());
    const session = await connect(f, 'comment', saved, 'modern', { malformed: change });
    const value = await session.call();
    assert.equal(value.ok, false);
    assert.equal(value.error.code, 'MCP_TASK_RESULT_INVALID');
    assert.equal(value.dispatched, true);
    assert.equal(value.effect, 'unknown');
    assert.equal(Object.hasOwn(value, 'committed'), false);
    assert.equal(Object.hasOwn(value, 'result'), false);
    assert.equal(session.counts.closes, 1);
  });
}

test('task short receipts: indeterminate renewal refusal is not a definite absence or a live receipt', async t => {
  const f = fixture(t), saved = receipt(f, 'renew', randomUUID());
  const error = new StoreError('STALE_ASSIGNMENT', 'Original counter could not be reconciled.',
    { indeterminate: true, effect: 'unknown', currentAttemptEffect: 'absent', retryable: false });
  const session = await connect(f, 'renew', saved, 'modern', { dispatchFailure: error });
  const value = await session.call();
  assert.equal(value.error.code, 'STALE_ASSIGNMENT');
  assert.equal(value.effect, 'unknown');
  assert.equal(Object.hasOwn(value, 'committed'), false);
  assert.equal(Object.hasOwn(value, 'result'), false);
  assert.deepEqual([session.counts.opens, session.counts.closes, session.counts.dispatches], [1, 1, 1]);
});

test('task short receipts: a 4KiB-class receipt keeps complete scalars in one whole detail under a smaller reply cap', () => {
  const result = { state: 'in_progress', assignmentGeneration: 1, renewalNumber: 2, expiresAt: leaseExpiry,
    commandDigest: '3'.repeat(64), continued: false, preparation: false, policyRevision: 1,
    changedCount: 1, removedCount: 0, roleCount: 1 };
  for (const key of ['assignmentId', 'commentId', 'questionId', 'runId', 'grantId', 'attemptId'])
    result[key] = key[0].repeat(200);
  result.reviewRef = 'review:' + 'v'.repeat(200);
  const original = { requestId: 'r'.repeat(200), digest: '2'.repeat(64), operation: 'comment',
    actorId: actor.sessionUuid, projectId: 'project', target: { kind: 'task', id: 't'.repeat(200) },
    at, expiresAt: receiptExpiry, revision: 8, eventSeq: 41, result };
  assert.ok(bytes(original) > 2048 && bytes(original) <= 4096);
  const value = { ok: true, ...original, replayed: false }, publications = [];
  const output = formatTaskReceipt(value, { receipt: original, maxBytes: 1024,
    writeDetail(full) { publications.push(structuredClone(full)); return 'details:00000000-0000-4000-8000-000000000001'; } });
  assert.ok(Buffer.byteLength(output, 'utf8') <= 1024);
  assert.equal(output.endsWith('\n'), true);
  const summary = JSON.parse(output);
  assert.equal(summary.requestId, original.requestId);
  assert.equal(summary.taskId, original.target.id);
  assert.equal(summary.revision, 8);
  assert.equal(summary.eventSeq, 41);
  assert.equal(summary.committed, true);
  assert.deepEqual(summary.result, { detailRef: summary.detail, jsonPointer: '/result' });
  assert.deepEqual(publications, [value], 'One original whole value, no second publication or shortened IDs.');
});

function expiredResult(saved, currentRevision = 99) {
  const { expiresAt, result, ...fingerprint } = saved;
  return new StoreError('ALREADY_COMMITTED', 'The original historical receipt expired.', {
    requestId: saved.requestId,
    committed: { ...fingerprint, source: saved.eventSeq === null ? 'expired_receipt' : 'event' },
    currentRevision, replayed: false, effect: 'committed', retryable: false,
    ...(currentRevision === null ? { currentRevisionError: {
      code: 'RUN_DEADLINE_EXCEEDED', message: 'Private diagnostic is excluded from this projection.',
    } } : {}),
  });
}
function assertJournal(value, saved, currentRevision) {
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'ALREADY_COMMITTED');
  assert.equal(value.committed, true);
  assert.equal(value.effect, 'committed');
  assert.equal(value.requestId, saved.requestId);
  assert.equal(value.taskId, saved.target.id);
  assert.equal(value.revision, saved.revision);
  assert.equal(value.currentRevision, currentRevision);
  assert.equal(value.eventSeq, saved.eventSeq);
  assert.equal(value.replayed, false, 'Journal evidence is not a replayed live receipt.');
  assert.equal(value.retryable, false);
  assert.equal(Object.hasOwn(value, 'result'), false, 'No historical result body is reconstructed.');
  assert.equal(Object.hasOwn(value, 'task'), false);
  assert.equal(value.error.details.committed.digest, saved.digest);
  assert.equal(value.error.details.committed.revision, saved.revision);
  assert.equal(Object.hasOwn(value.error.details.committed, 'result'), false);
  if (currentRevision === null) assert.deepEqual(value.error.details.currentRevisionError,
    { code: 'RUN_DEADLINE_EXCEEDED' });
}

for (const operation of ['comment', 'edit', 'renew']) {
  test('task short receipts: CLI retains nominal expired commit for ' + operation, async t => {
    const f = fixture(t), saved = receipt(f, operation, randomUUID());
    const result = await cli(f, operation, saved, { dispatchFailure: expiredResult(saved) });
    assert.equal(result.response.exitCode, 1);
    assertJournal(result.value, saved, 99);
    assert.notEqual(result.value.currentRevision, result.value.revision);
  });
}
for (const currentRevision of [99, null]) {
  test('task short receipts: MCP keeps journal revision separate from current ' + currentRevision, async t => {
    const f = fixture(t), saved = receipt(f, 'renew', randomUUID());
    const session = await connect(f, 'renew', saved, 'modern',
      { dispatchFailure: expiredResult(saved, currentRevision) });
    assertJournal(await session.call(), saved, currentRevision);
    assert.deepEqual([session.counts.opens, session.counts.closes, session.counts.dispatches], [1, 1, 1]);
  });
}
test('task short receipts: nominal journal projection binds both supported target kinds and rejects forged or conflicting evidence', () => {
  const saved = { requestId: 'original-request', digest: '1'.repeat(64), operation: 'comment',
    projectId: 'project', actorId: actor.sessionUuid, target: { kind: 'task', id: 'task' },
    at, expiresAt: receiptExpiry, revision: 7, eventSeq: 41, result: { commentId: 'comment' } };
  const expected = { requestId: saved.requestId, targetId: 'task', targetKind: 'task',
    projectId: 'project', actorId: actor.sessionUuid, operation: 'comment' };
  const nominal = expiredResult(saved);
  const projected = projectCommittedRequest(nominal, expected, StoreError);
  assert.ok(projected);
  assert.equal(projected.currentRevision, 99);
  assert.equal(projected.committed.revision, 7);
  const historicalRenew = expiredResult({ ...saved, operation: 'renew' });
  assert.equal(projectCommittedRequest(historicalRenew, { ...expected, operation: 'renew' }, StoreError)
    .committed.eventSeq, 41, 'A retained historical renewal journal event remains known evidence.');
  assert.equal(projectCommittedRequest(Object.assign(new Error(nominal.message), {
    code: nominal.code, details: structuredClone(nominal.details) }), expected, StoreError), null);
  for (const alter of [
    details => { details.committed.target.id = 'other-task'; },
    details => { details.committed.projectId = 'other-project'; },
    details => { details.committed.actorId = 'other-actor'; },
    details => { details.committed.digest = 'not-a-digest'; },
    details => { details.committed.result = {}; },
    details => { details.currentRevision = -1; },
    details => { details.indeterminate = true; },
    details => { details.retryable = true; },
  ]) {
    const changed = structuredClone(nominal.details);
    alter(changed);
    assert.equal(projectCommittedRequest(new StoreError(nominal.code, nominal.message, changed), expected, StoreError), null);
  }
  const policy = expiredResult({ ...saved, operation: 'role_policy_update',
    target: { kind: 'role_policy', id: 'project' }, revision: 3 });
  const policyProjection = projectCommittedRequest(policy, { ...expected,
    targetKind: 'role_policy', targetId: 'project', operation: 'role_policy_update' }, StoreError);
  assert.equal(policyProjection.committed.revision, 3);
  assert.equal(policyProjection.currentRevision, 99);
  for (const key of ['task', 'result', 'roleCount', 'changedCount', 'removedCount'])
    assert.equal(Object.hasOwn(policyProjection.committed, key), false, key);
});
test('task short receipts: a nominal-code lookalike does not become committed through the actual SDK', async t => {
  const f = fixture(t), saved = receipt(f, 'comment', randomUUID()), nominal = expiredResult(saved);
  const error = Object.assign(new Error(nominal.message), { code: nominal.code, details: nominal.details });
  const session = await connect(f, 'comment', saved, 'modern', { dispatchFailure: error });
  const value = await session.call();
  assert.equal(value.error.code, 'MCP_TASK_OPERATION_FAILED');
  assert.equal(value.effect, 'unknown');
  assert.equal(Object.hasOwn(value, 'committed'), false);
  assert.equal(Object.hasOwn(value, 'revision'), false);
});
test('task short receipts: journal compaction keeps both revisions and one exact fingerprint detail', () => {
  const saved = { requestId: 'r'.repeat(180), digest: '1'.repeat(64), operation: 'comment',
    actorId: actor.sessionUuid, projectId: 'p'.repeat(180),
    target: { kind: 'task', id: 't'.repeat(180) }, at, expiresAt: receiptExpiry,
    revision: 7, eventSeq: 41, result: { commentId: 'comment' } };
  const committed = projectCommittedRequest(expiredResult(saved), { targetKind: 'task' }, StoreError);
  assert.ok(committed);
  const value = { ok: false, ...committedTaskFacts(committed),
    error: { code: 'ALREADY_COMMITTED', details: committed } }, publications = [];
  const output = formatTaskReceipt(value, { committed, maxBytes: 1024, writeDetail(original) {
    publications.push(structuredClone(original)); return 'details:00000000-0000-4000-8000-000000000002';
  } });
  assert.ok(Buffer.byteLength(output, 'utf8') <= 1024);
  const summary = JSON.parse(output);
  assert.equal(summary.requestId, saved.requestId);
  assert.equal(summary.taskId, saved.target.id);
  assert.equal(summary.revision, 7);
  assert.equal(summary.currentRevision, 99);
  assert.equal(summary.replayed, false);
  assert.equal(Object.hasOwn(summary, 'result'), false);
  assert.deepEqual(summary.error.details, { detailRef: summary.detail, jsonPointer: '/error/details' });
  assert.deepEqual(publications, [value]);
});

test('task short receipts: CLI prelookup evidence does not prove matching mutation intent', async t => {
  const f = fixture(t), saved = receipt(f, 'comment', randomUUID());
  const result = await cli(f, 'comment', saved, { lookupFailure: expiredResult(saved) });
  assert.equal(result.response.exitCode, 1);
  assert.equal(result.counts.dispatches, 0);
  assert.equal(Object.hasOwn(result.value, 'committed'), false);
  assert.equal(Object.hasOwn(result.value, 'revision'), false);
  assert.equal(Object.hasOwn(result.value, 'result'), false);
  assert.equal(Object.hasOwn(result.value, 'replayed'), false);
});
test('task short receipts: ordinary CLI rejects an unrelated returned task without committed projection', async t => {
  const f = fixture(t), saved = receipt(f, 'comment', randomUUID());
  const result = await cli(f, 'comment', saved,
    { malformed: outcome => { outcome.result.target.id = 'another-task'; } });
  assert.equal(result.response.exitCode, 1);
  assert.equal(result.value.error.code, 'TASK_OPERATION_RESULT_INVALID');
  assert.equal(result.value.dispatched, true);
  assert.equal(result.value.effect, 'unknown');
  assert.equal(Object.hasOwn(result.value, 'committed'), false);
});


function largeReceipt(f, operation) {
  const result = { state: 'in_progress', status: 's'.repeat(200), decision: 'd'.repeat(200),
    reviewRef: 'review:' + 'v'.repeat(200), assignmentGeneration: 0, renewalNumber: 1,
    expiresAt: leaseExpiry, commandDigest: '3'.repeat(64), continued: false, preparation: false,
    policyRevision: 1, changedCount: 1, removedCount: 0, roleCount: 1 };
  for (const key of ['assignmentId', 'commentId', 'questionId', 'runId', 'grantId', 'attemptId'])
    result[key] = key[0].repeat(200);
  const { expiresAt, ...input } = receipt(f, operation, randomUUID(), result);
  const saved = buildShortReceipt(input);
  assert.ok(bytes(saved) > 2048 && bytes(saved) <= SHORT_RECEIPT_MAX_BYTES);
  return saved;
}
function assertCompactFailure(value, saved, causeCode) {
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
  assert.equal(value.error.causeCode, causeCode);
  assert.equal(value.requestId, saved.requestId);
  assert.equal(value.taskId, saved.target.id);
  assert.equal(value.revision, saved.revision);
  assert.equal(value.eventSeq, saved.eventSeq);
  assert.equal(value.committed, true);
  assert.equal(value.replayed, false);
  assert.equal(value.cleanupFailed, true, 'The original output failure survives a secondary close failure.');
  assert.equal(value.resultOmitted, true, 'Unavailable scalar detail is explicitly omitted, never reconstructed.');
  for (const key of ['result', 'task', 'detail']) assert.equal(Object.hasOwn(value, key), false, key);
}
for (const operation of ['edit', 'comment']) {
  test('task short receipts: CLI retains a native 4KiB-class ' + operation + ' receipt after detail and close failure', async t => {
    const f = fixture(t), saved = largeReceipt(f, operation);
    const blocked = path.join(f.root, '.nomera-shift', 'details');
    // This is the owned fixture's real publication boundary, not an alternative writer.
    fs.rmSync(blocked, { recursive: true, force: true });
    fs.writeFileSync(blocked, 'Original detail path refusal.\n');
    const result = await cli(f, operation, saved, { closeFailure: true });
    assert.equal(result.response.exitCode, 1);
    assertCompactFailure(result.value, saved, 'SYMLINK_PATH_REFUSED');
    assert.equal(fs.readFileSync(blocked, 'utf8'), 'Original detail path refusal.\n');
    assert.deepEqual([result.counts.opens, result.counts.closes, result.counts.dispatches], [1, 1, 1]);
  });
}
for (const era of ['legacy', 'modern']) {
  test('task short receipts: actual ' + era + ' SDK retains a native 4KiB-class receipt without retrying failed publication', async t => {
    const f = fixture(t), saved = largeReceipt(f, 'comment');
    const session = await connect(f, 'comment', saved, era, { detailFailure: true, closeFailure: true });
    assertCompactFailure(await session.call(), saved, 'DETAIL_CONTROL');
    assert.deepEqual([session.detail.factories, session.detail.writes], [1, 1]);
    assert.deepEqual(session.detail.values,
      [{ ok: true, kind: 'task-mutation', ...saved, replayed: false }],
      'Only the original complete success value reached the one failed publication.');
    assert.deepEqual([session.counts.opens, session.counts.closes, session.counts.dispatches], [1, 1, 1]);
  });
}
test('task short receipts: a 4KiB-class eventless renewal survives expired output budget without a publication attempt', async t => {
  const f = fixture(t), saved = largeReceipt(f, 'renew');
  let now = 0;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => now });
  const session = await connect(f, 'renew', saved, 'modern',
    { operationContext, expire: () => { now = 101; }, detailFailure: true, closeFailure: true });
  assertCompactFailure(await session.call(), saved, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(saved.eventSeq, null);
  assert.deepEqual([session.detail.factories, session.detail.writes], [0, 0]);
  assert.deepEqual([session.counts.opens, session.counts.closes, session.counts.dispatches], [1, 1, 1]);
});
test('task short receipts: bounded journal failure keeps original and current coordinates without requiring detail publication', () => {
  const saved = { requestId: 'r'.repeat(180), digest: '1'.repeat(64), operation: 'comment',
    actorId: actor.sessionUuid, projectId: 'p'.repeat(180),
    target: { kind: 'task', id: 't'.repeat(180) }, at, expiresAt: receiptExpiry,
    revision: 7, eventSeq: 41, result: { commentId: 'comment' } };
  const committed = projectCommittedRequest(expiredResult(saved), { targetKind: 'task' }, StoreError);
  const value = { ok: false, ...committedTaskFacts(committed), cleanupFailed: true,
    error: { code: 'ALREADY_COMMITTED', details: committed } };
  assert.ok(bytes(value) > 1024);
  const minimal = compactTaskFailure(value, { committed });
  assert.ok(bytes(minimal) <= 1024);
  assert.equal(minimal.requestId, saved.requestId);
  assert.equal(minimal.taskId, saved.target.id);
  assert.equal(minimal.revision, 7);
  assert.equal(minimal.currentRevision, 99);
  assert.equal(minimal.eventSeq, 41);
  assert.equal(minimal.committed, true);
  assert.equal(minimal.replayed, false);
  assert.equal(minimal.effect, 'committed');
  assert.equal(minimal.retryable, false);
  assert.equal(minimal.cleanupFailed, true);
  assert.equal(minimal.error.code, 'ALREADY_COMMITTED');
  assert.equal(minimal.evidenceOmitted, true);
  for (const key of ['detail', 'result', 'task']) assert.equal(Object.hasOwn(minimal, key), false, key);
  assert.equal(Object.hasOwn(minimal.error, 'details'), false);
});
