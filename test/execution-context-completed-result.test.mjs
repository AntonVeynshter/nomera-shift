import test from 'node:test';
import assert from 'node:assert/strict';
import { ShiftError } from '../src/errors.mjs';
import { safeDiagnostic } from '../src/platform-primitives.mjs';
import { awaitExecutionPhase, isExecutionControlError } from '../src/execution-context.mjs';

async function settledError(clockError, result, { allowExpiredResult = false } = {}) {
  let reads = 0, calls = 0, caught, threw = false;
  const context = { remainingMs() { if (reads++ === 0) return 10; throw clockError; } };
  try {
    await awaitExecutionPhase(async budget => {
      calls++;
      assert.equal(budget, 10);
      await Promise.resolve();
      return result;
    }, context, { allowExpiredResult });
  } catch (error) { threw = true; caught = error; }
  assert.equal(threw, true);
  assert.equal(calls, 1);
  assert.equal(reads, 2);
  return caught;
}
const receipt = () => ({ receiptId: 'fixture-receipt', requestId: 'fixture-request', effect: 'committed' });
const codes = ['RUN_DEADLINE_INVALID', 'RUN_CONTEXT_INVALID', 'RUN_DEADLINE_EXCEEDED'];
const shapes = [
  ['frozen', e => Object.freeze(e)],
  ['nonextensible', e => Object.preventExtensions(e)],
  ['sealed', e => Object.seal(e)],
  ['nonwritable-result', e => Object.defineProperty(e, 'result', { value: 'old-result', writable: false })],
];
for (const code of codes) for (const [name, prepare] of shapes) for (const allowExpiredResult of [false, true]) {
  test(name + ' post-success ' + code + ' retains result, allowExpiredResult=' + allowExpiredResult, async () => {
    const details = { source: 'fixture-clock' };
    const original = prepare(new ShiftError(code, 'Fixture context check failed', details)), value = receipt();
    const error = await settledError(original, value, { allowExpiredResult });
    assert.notEqual(error, original);
    assert.ok(error instanceof ShiftError);
    assert.equal(isExecutionControlError(error), true);
    assert.equal(error.code, code);
    assert.equal(error.message, original.message);
    assert.equal(error.details, details);
    assert.equal(Object.hasOwn(error.details, 'effect'), false);
    assert.equal(error.cause, original);
    assert.equal(error.result, value);
    const normalized = { status: 'unknown', reason: 'fixture-normalized' };
    error.result = normalized;
    assert.equal(error.result, normalized);
    assert.equal(original.result, name === 'nonwritable-result' ? 'old-result' : undefined);
    assert.equal(Object.hasOwn(original, 'cause'), false);
  });
}
test('ordinary mutable control errors retain their identity, fields and prior cause', async () => {
  for (const code of codes) for (const value of [receipt(), NaN, -0]) {
    const original = new ShiftError(code, 'Fixture mutable failure', { source: 'clock' });
    const priorCause = new Error('Earlier diagnostic');
    original.cause = priorCause;
    const error = await settledError(original, value);
    assert.equal(error, original);
    assert.ok(Object.is(error.result, value));
    assert.equal(error.cause, priorCause);
    assert.equal(isExecutionControlError(error), true);
  }
});
test('mutable non-control Error and object causes keep their previous identity', async () => {
  for (const original of [new Error('Fixture error'), { code: 'RUN_CONTEXT_INVALID' }]) {
    const value = receipt(), error = await settledError(original, value);
    assert.equal(error, original);
    assert.equal(error.result, value);
    assert.equal(isExecutionControlError(error), false);
  }
});
test('a frozen non-control ShiftError stays a non-control ShiftError', async () => {
  const details = { source: 'fixture-clock' };
  const original = Object.freeze(new ShiftError('FIXTURE_CLOCK_FAILURE', 'Fixture refusal', details));
  const value = receipt(), error = await settledError(original, value);
  assert.ok(error instanceof ShiftError);
  assert.equal(isExecutionControlError(error), false);
  assert.equal(error.code, original.code);
  assert.equal(error.message, original.message);
  assert.equal(error.details, details);
  assert.equal(error.cause, original);
  assert.equal(error.result, value);
});
test('an arbitrary Error with a control-code spelling is not promoted to a control error', async () => {
  const original = Object.freeze(Object.assign(new Error('Fixture generic error'), { code: 'RUN_CONTEXT_INVALID' }));
  const value = receipt(), error = await settledError(original, value);
  assert.ok(error instanceof Error);
  assert.equal(error instanceof ShiftError, false);
  assert.equal(isExecutionControlError(error), false);
  assert.equal(error.cause, original);
  assert.equal(error.result, value);
  assert.equal(error.details, undefined);
});
test('primitive and frozen object causes retain exact cause and completed result', async () => {
  const causes = [null, undefined, false, 0, 'fixture-clock-failure', Symbol('clock'), 1n,
    Object.freeze({ code: 'RUN_CONTEXT_INVALID', details: { effect: 'committed' }, result: 'stale' })];
  for (const original of causes) {
    const value = receipt(), error = await settledError(original, value);
    assert.ok(error instanceof Error);
    assert.equal(isExecutionControlError(error), false);
    assert.equal(error.cause, original);
    assert.equal(error.result, value);
    assert.equal(error.details, undefined);
    error.result = 'normalized';
    assert.equal(error.result, 'normalized');
  }
});
for (const mode of ['throws', 'ignores']) {
  test('a result setter that ' + mode + ' cannot discard the completed result', async () => {
    const original = new ShiftError('RUN_CONTEXT_INVALID', 'Fixture clock failure');
    let writes = 0;
    Object.defineProperty(original, 'result', {
      get() { return 'stale'; },
      set() { writes++; if (mode === 'throws') throw new Error('Fixture setter failed'); },
    });
    const value = receipt(), error = await settledError(original, value);
    assert.equal(writes, 1);
    assert.notEqual(error, original);
    assert.equal(isExecutionControlError(error), true);
    assert.equal(error.cause, original);
    assert.equal(error.result, value);
  });
}
test('completed primitive and special numeric values are retained exactly', async () => {
  for (const value of [undefined, null, false, 0, -0, NaN, Symbol('value'), 1n, receipt()]) {
    const original = Object.freeze(new Error('Fixture clock failure'));
    const error = await settledError(original, value);
    assert.equal(error.cause, original);
    assert.ok(Object.is(error.result, value));
  }
});
test('invalid post-success budget still yields the existing typed error with its result', async () => {
  let reads = 0, calls = 0;
  const value = receipt(), context = { remainingMs() { return reads++ === 0 ? 10 : NaN; } };
  await assert.rejects(awaitExecutionPhase(() => { calls++; return value; }, context), error => {
    assert.equal(isExecutionControlError(error), true);
    assert.equal(error.code, 'RUN_CONTEXT_INVALID');
    assert.equal(error.result, value);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(reads, 2);
});
test('a failed initial context check has no completed result or invocation', async () => {
  const original = Object.freeze(new ShiftError('RUN_CONTEXT_INVALID', 'Fixture admission failed'));
  let calls = 0;
  await assert.rejects(awaitExecutionPhase(() => { calls++; return receipt(); },
    { remainingMs() { throw original; } }), error => error === original);
  assert.equal(calls, 0);
  assert.equal(Object.hasOwn(original, 'result'), false);
});

test('fallback preserves bounded ordinary-error facts without inferring outcome from the result', async () => {
  const details = Object.freeze({ effect: 'unknown', requestId: 'clock-request', receiptId: 'clock-receipt' });
  const original = Object.freeze(Object.assign(new Error('Private fixture diagnostic'), {
    code: 'RUN_CONTEXT_INVALID', details, operation: 'fixture-existing-observation',
    retryable: false, committed: false, runId: 'clock-run',
  }));
  const value = receipt(), error = await settledError(original, value);
  assert.equal(error instanceof ShiftError, false);
  assert.equal(isExecutionControlError(error), false);
  assert.equal(error.code, original.code);
  assert.equal(error.cause, original);
  assert.equal(error.result, value);
  assert.equal(error.details, details);
  assert.deepEqual(safeDiagnostic(error), safeDiagnostic(original));
});
