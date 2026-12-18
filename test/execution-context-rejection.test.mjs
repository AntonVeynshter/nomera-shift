import test from 'node:test';
import assert from 'node:assert/strict';
import { ShiftError } from '../src/errors.mjs';
import { awaitExecutionPhase } from '../src/execution-context.mjs';

function primary() {
  return new ShiftError('COMMITTED_DISPLAY_FAILURE', 'Fixture output failure',
    { effect: 'committed', receiptId: 'fixture-receipt', requestId: 'fixture-request' });
}
function clock(mode) {
  const failure = new Error('Fixture clock failed');
  let reads = 0;
  return { failure, get reads() { return reads; }, context: {
    remainingMs() {
      if (reads++ === 0) return 10;
      if (mode === 'throws') throw failure;
      if (mode === 'invalid') return NaN;
      return mode === 'expired' ? 0 : 5;
    },
  } };
}
const shapes = [
  ['frozen', value => Object.freeze(value)],
  ['nonextensible', value => Object.preventExtensions(value)],
  ['sealed', value => Object.seal(value)],
];
for (const [name, prepare] of shapes) for (const mode of ['expired', 'throws', 'invalid']) {
  for (const allowExpiredResult of [false, true]) {
    test(name + ' phase rejection stays original after ' + mode + ', allowExpiredResult=' + allowExpiredResult, async () => {
      const original = prepare(primary()), details = original.details, c = clock(mode);
      let calls = 0;
      await assert.rejects(awaitExecutionPhase(async budget => {
        calls++;
        assert.equal(budget, 10);
        await Promise.resolve();
        throw original;
      }, c.context, { allowExpiredResult }), error => {
        assert.equal(error, original);
        assert.equal(error.code, 'COMMITTED_DISPLAY_FAILURE');
        assert.equal(error.details, details);
        assert.equal(error.details.effect, 'committed');
        assert.equal(error.details.receiptId, 'fixture-receipt');
        assert.equal(error.details.requestId, 'fixture-request');
        return true;
      });
      assert.equal(calls, 1);
      assert.equal(c.reads, 2);
    });
  }
}
test('a nonwritable deadline marker does not become a fabricated clock error', async () => {
  const original = primary(), c = clock('expired');
  Object.defineProperty(original, 'deadlineExceeded', { value: false, writable: false });
  await assert.rejects(awaitExecutionPhase(() => { throw original; }, c.context), error => error === original);
  assert.equal(original.deadlineExceeded, false);
  assert.equal(Object.hasOwn(original, 'contextError'), false);
});
test('a nonwritable clock annotation cannot replace the primary refusal', async () => {
  const original = primary(), c = clock('throws'), retained = new Error('Previously retained context');
  Object.defineProperty(original, 'contextError', { value: retained, writable: false });
  await assert.rejects(awaitExecutionPhase(() => { throw original; }, c.context), error => error === original);
  assert.equal(original.contextError, retained);
});
test('a throwing optional annotation setter cannot replace or relabel the primary failure', async () => {
  const original = primary(), c = clock('expired');
  Object.defineProperty(original, 'deadlineExceeded', { set() { throw new Error('Fixture setter rejected'); } });
  await assert.rejects(awaitExecutionPhase(() => { throw original; }, c.context), error => error === original);
  assert.equal(Object.hasOwn(original, 'contextError'), false);
});
test('ordinary mutable errors retain the existing optional annotations', async () => {
  for (const mode of ['expired', 'throws', 'invalid']) {
    const original = primary(), c = clock(mode);
    await assert.rejects(awaitExecutionPhase(() => { throw original; }, c.context), error => error === original);
    if (mode === 'expired') {
      assert.equal(original.deadlineExceeded, true);
      assert.equal(original.contextError, undefined);
    } else if (mode === 'throws') assert.equal(original.contextError, c.failure);
    else assert.equal(original.contextError.code, 'RUN_CONTEXT_INVALID');
  }
});
test('sealed errors with existing writable annotation fields remain annotatable', async () => {
  for (const mode of ['expired', 'throws']) {
    const original = primary(), c = clock(mode);
    original.deadlineExceeded = false;
    original.contextError = null;
    Object.seal(original);
    await assert.rejects(awaitExecutionPhase(() => { throw original; }, c.context), error => error === original);
    if (mode === 'expired') assert.equal(original.deadlineExceeded, true);
    else assert.equal(original.contextError, c.failure);
  }
});
test('a frozen original remains untouched while positive budget remains', async () => {
  const original = Object.freeze(primary()), c = clock('positive');
  await assert.rejects(awaitExecutionPhase(() => { throw original; }, c.context), error => error === original);
  assert.equal(Object.hasOwn(original, 'deadlineExceeded'), false);
  assert.equal(Object.hasOwn(original, 'contextError'), false);
});
test('non-Error thrown values retain their identity without wrapping or replay', async () => {
  for (const value of [null, undefined, 'fixture-refusal', 0, Symbol('fixture'), Object.freeze({ receiptId: 'value-receipt' })]) {
    const c = clock('expired');
    let caught = false, calls = 0;
    try { await awaitExecutionPhase(() => { calls++; throw value; }, c.context); }
    catch (error) { caught = true; assert.equal(error, value); }
    assert.equal(caught, true);
    assert.equal(calls, 1);
  }
});
