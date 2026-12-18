import test from 'node:test';
import assert from 'node:assert/strict';
import { projectRequestMetadata } from '../src/request-metadata.mjs';

const context = { projectId: 'short-project', requestId: 'short-request' };
const at = '2026-12-12T00:00:00.000Z';
const expiresAt = '2026-12-13T00:00:00.000Z';
function receipt({ operation = 'claim', revision = 4, eventSeq = 12 } = {}) {
  const digest = 'b'.repeat(64);
  const result = { requestId: context.requestId, digest, operation,
    actorId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', projectId: context.projectId,
    target: { kind: 'task', id: 'original-task' }, at, expiresAt, revision, eventSeq,
    result: { assignmentId: 'original-assignment', generation: 2 } };
  return { requestId: context.requestId, digest, operation, at, expiresAt, result };
}
const expected = (operation = 'claim', revision = 4, eventSeq = 12) => ({
  ok: true, schema: 'shift.request-metadata.v1', committed: true,
  projectId: context.projectId, requestId: context.requestId, operation,
  committedAt: at, eventSeq, taskId: 'original-task', revision,
});

test('short request metadata keeps the original task coordinates and leaves the receipt intact', () => {
  const value = receipt(), original = structuredClone(value);
  assert.deepEqual(projectRequestMetadata(value, context), expected());
  assert.deepEqual(value, original);
  assert.equal(Object.hasOwn(value.result, 'task'), false);
  assert.equal(Object.hasOwn(value, 'request'), false);
});

test('eventless renewal metadata retains null event and never substitutes lease expiry for receipt time', () => {
  const value = receipt({ operation: 'renew', revision: 8, eventSeq: null });
  value.result.result = { renewalNumber: 17, expiresAt: '2026-12-12T01:00:00.000Z' };
  const metadata = projectRequestMetadata(value, context);
  assert.deepEqual(metadata, expected('renew', 8, null));
  assert.equal(metadata.eventSeq, null);
  assert.equal(value.result.result.renewalNumber, 17);
  assert.notEqual(value.result.result.expiresAt, value.expiresAt);
});

test('short create metadata binds the actual created target with revision one', () => {
  assert.deepEqual(projectRequestMetadata(receipt({ operation: 'create', revision: 1 }), context),
    expected('create', 1));
});

test('metadata does not expose short result scalars or a private diagnostic body', () => {
  const value = receipt();
  value.result.result = { runId: 'private-run', privateDiagnostic: 'private-text-'.repeat(1000) };
  const metadata = projectRequestMetadata(value, context);
  assert.deepEqual(metadata, expected());
  assert.equal(JSON.stringify(metadata).includes('private'), false);
});

test('inconsistent short receipt identity and target fail without producing metadata', () => {
  for (const mutate of [
    value => { value.requestId = 'different-request'; },
    value => { value.result.requestId = 'different-request'; },
    value => { value.result.projectId = 'different-project'; },
    value => { value.result.operation = 'comment'; },
    value => { value.result.at = '2026-12-12T00:00:01.000Z'; },
    value => { value.result.digest = 'c'.repeat(64); },
    value => { value.digest = value.result.digest = 'invalid-digest'; },
    value => { value.result.expiresAt = '2026-12-14T00:00:00.000Z'; },
    value => { value.result.target.kind = 'role_policy'; },
    value => { value.result.target.id = ''; },
    value => { value.result.revision = 0; },
  ]) {
    const value = receipt(); mutate(value);
    assert.throws(() => projectRequestMetadata(value, context),
      /^Error: The stored request metadata is invalid or inconsistent\.$/);
  }
});

test('only eventless renewal accepts a null sequence and creation keeps revision one', () => {
  for (const value of [
    receipt({ eventSeq: null }), receipt({ eventSeq: 0 }),
    receipt({ operation: 'renew', eventSeq: 12 }),
    receipt({ operation: 'create', revision: 2 }),
  ]) assert.throws(() => projectRequestMetadata(value, context),
    /^Error: The stored request metadata is invalid or inconsistent\.$/);
});

test('legacy task receipt metadata remains unchanged through the same projection', () => {
  const legacy = { requestId: context.requestId, operation: 'claim', at,
    request: { projectId: context.projectId, operation: 'claim', targetId: 'original-task' },
    result: { requestId: context.requestId, eventSeq: 12,
      task: { projectId: context.projectId, id: 'original-task', revision: 4 } } };
  assert.deepEqual(projectRequestMetadata(legacy, context), expected());
});

test('durable event and expired renewal metadata preserve original coordinates without a receipt body', () => {
  for (const [source, operation, revision, eventSeq] of [
    ['event', 'claim', 4, 12],
    ['expired_receipt', 'claim', 4, 12],
    ['expired_receipt', 'renew', 8, null],
  ]) {
    const { expiresAt: discardedExpiry, result: discardedBody, ...value } =
      receipt({ operation, revision, eventSeq }).result;
    value.source = source;
    const reads = [];
    for (const key of ['actorId', 'privateBody']) Object.defineProperty(value, key, {
      configurable: true, enumerable: true,
      get() { reads.push(key); throw new Error('private durable field'); },
    });
    assert.equal(Object.hasOwn(value, 'expiresAt'), false);
    assert.equal(Object.hasOwn(value, 'result'), false);
    assert.deepEqual(projectRequestMetadata(value, context), expected(operation, revision, eventSeq));
    assert.deepEqual(reads, []);
    assert.equal(value.source, source);
  }
});

test('durable metadata keeps task identity, digest and original event validation after expiry', () => {
  const committed = () => {
    const { expiresAt: discardedExpiry, result: discardedBody, ...value } = receipt().result;
    return { ...value, source: 'event' };
  };
  for (const mutate of [
    value => { value.requestId = 'different-request'; },
    value => { value.projectId = 'different-project'; },
    value => { value.digest = 'invalid-digest'; },
    value => { value.source = 'current-task'; },
    value => { value.target.kind = 'role_policy'; },
    value => { value.at = '2026-12-12T00:00:00Z'; },
    value => { value.eventSeq = null; },
    value => { value.operation = 'create'; },
    value => { value.operation = 'renew'; },
  ]) {
    const value = committed(); mutate(value);
    assert.throws(() => projectRequestMetadata(value, context),
      /^Error: The stored request metadata is invalid or inconsistent\.$/);
  }
  let reads = 0;
  const value = committed();
  Object.defineProperty(value, 'revision', {
    enumerable: true, get() { reads++; throw new Error('untrusted revision'); },
  });
  assert.throws(() => projectRequestMetadata(value, context),
    /^Error: The stored request metadata is invalid or inconsistent\.$/);
  assert.equal(reads, 0);
});
