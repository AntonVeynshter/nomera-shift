import test from 'node:test';
import assert from 'node:assert/strict';
import { ShiftError } from '../src/errors.mjs';
import { createExecutionContext, remainingExecutionMs, requireExecutionBudget, awaitExecutionPhase,
  isExecutionControlError } from '../src/execution-context.mjs';

test('one deadline is forwarded through nested calls without resetting the default', () => {
  let time = 100;
  const context = createExecutionContext({ deadlineMs: 1000 }, { now: () => time });
  time = 350;
  assert.equal(requireExecutionBudget(context), 750);
  assert.equal(createExecutionContext({ operationContext: context }), context);
  time = 1099.5;
  assert.equal(remainingExecutionMs(context), 0);
  assert.throws(() => requireExecutionBudget(context), { code: 'RUN_DEADLINE_EXCEEDED' });
  time = 200;
  assert.equal(remainingExecutionMs(context), 0);
  assert.equal(createExecutionContext({}, { now: () => 10 }).remainingMs(), 30000);
});

test('deadline limits reject ordinary invalid values without platform qualification', () => {
  for (const deadlineMs of [0, 60001, 1.5, NaN, '100']) {
    assert.throws(() => createExecutionContext({ deadlineMs }), { code: 'RUN_DEADLINE_INVALID' });
  }
  for (const deadlineMs of [1, 60000]) {
    assert.equal(createExecutionContext({ deadlineMs }, { now: () => 0 }).remainingMs(), deadlineMs);
  }
  assert.throws(() => createExecutionContext({ operationContext: {}, deadlineMs: 10 }), { code: 'RUN_DEADLINE_INVALID' });
  assert.throws(() => createExecutionContext({}, { now: () => NaN }), { code: 'RUN_CONTEXT_INVALID' });
});

test('expired context prevents new effects', async () => {
  let time = 0;
  const context = createExecutionContext({ deadlineMs: 1 }, { now: () => time });
  time = 1;
  let calls = 0;
  await assert.rejects(awaitExecutionPhase(() => { calls += 1; }, context), { code: 'RUN_DEADLINE_EXCEEDED' });
  assert.equal(calls, 0);
});

test('awaited phase is observed to completion and can preserve an already confirmed receipt', async () => {
  let time = 0;
  const context = createExecutionContext({ deadlineMs: 10 }, { now: () => time });
  const receipt = { committed: true, requestId: 'request-1', receiptId: 'receipt-1' };
  const result = await awaitExecutionPhase(async budget => {
    assert.equal(budget, 10);
    time = 20;
    await Promise.resolve();
    return receipt;
  }, context, { allowExpiredResult: true });
  assert.equal(result, receipt);
  assert.equal(remainingExecutionMs(context), 0);
});

test('a late result and a primary rejection remain available after budget exhaustion', async () => {
  let time = 0;
  let context = createExecutionContext({ deadlineMs: 10 }, { now: () => time });
  const value = { observed: 'same-operation' };
  await assert.rejects(awaitExecutionPhase(async () => { time = 20; return value; }, context),
    error => isExecutionControlError(error) && error.result === value && error.details.effect === 'unknown');
  time = 0;
  context = createExecutionContext({ deadlineMs: 10 }, { now: () => time });
  const original = new ShiftError('COMMITTED_DISPLAY_FAILURE', 'Display failed', { effect: 'committed', receiptId: 'receipt-2' });
  await assert.rejects(awaitExecutionPhase(async () => { time = 20; throw original; }, context), error => {
    assert.equal(error, original);
    assert.equal(error.details.receiptId, 'receipt-2');
    assert.equal(error.deadlineExceeded, true);
    return true;
  });
});
