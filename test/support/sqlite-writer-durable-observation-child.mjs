// Test-only short-lived process. Every SQLite operation is genuine.
// Only the advisory hrtime sample is controlled; original budgets stay real.
import assert from 'node:assert/strict';
import process from 'node:process';
import { randomUUID, createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { observePlannedSqlite } from './sqlite-planned-admission-observer.mjs';
import { createExecutionContext } from '../../src/execution-context.mjs';
import { createAdvisoryTickClock } from '../../src/sqlite-admission-clock.mjs';

let received = false;
process.on('message', async input => {
  if (received) throw new Error('Only one public operation is allowed in this child.');
  received = true;
  const originalHrtime = process.hrtime.bigint;
  const trace = { budgetSamples: 0, expiryDisclosed: false, expiryRegistration: null };
  let observer, store, response, primary = null, restoreError = null;
  let hasPrimary = false, hasRestoreError = false;
  let exhausted = false, hooks = 0;
  const bounded = createExecutionContext({ deadlineMs: 5000 });
  const operationContext = {
    remainingMs() {
      assert.strictEqual(this, operationContext, 'The original context object must be retained.');
      trace.budgetSamples++;
      return exhausted ? 0 : bounded.remainingMs();
    },
  };
  try {
    assert.equal(input.kind, 'durable-observation-fixture');
    assert.match(input.tick, /^(0|[1-9][0-9]*)$/);
    const tick = BigInt(input.tick);
    process.hrtime.bigint = () => tick;
    const host = createHash('sha256').update(hostname()).digest('hex');
    const clockFields = createAdvisoryTickClock(host).fields(5000);

    observer = observePlannedSqlite({
      requestId: input.requestId,
      onRegistered({ ownNonce, writer }) {
        if (input.expireAfterRegistration) {
          // Only an observed queue append and returned native registration
          // COMMIT exhaust this SAME original context, never constructor GC.
          exhausted = true;
          trace.expiryDisclosed = true;
          trace.expiryRegistration = { ownNonce, writer };
        }
      },
    });
    const { openStore } = await import('../../src/store.mjs');
    store = openStore({
      ...input.settings, initialize: false, operationContext,
      authorize() { hooks++; return undefined; },
    });
    let outcome = null, failure = null;
    try {
      outcome = store.commentTask('target', { text: 'Independent fresh-client mutation.' }, {
        actor: input.actor, requestId: input.requestId, expectedRevision: 1,
      }, { includeOutcome: true });
    } catch (cause) {
      failure = { name: cause?.name ?? null, code: cause?.code ?? null,
        message: cause?.message ?? String(cause), details: cause?.details ?? null };
    }
    response = {
      schema: 'test.durable-observation-child.v1', pid: process.pid, freshProcessNonce: randomUUID(),
      requestId: input.requestId, controlledTick: tick.toString(), clockFields, host,
      hooks, trace: { ...observer.trace, ...trace }, outcome, failure, originalDeadlineMs: 5000,
      contextExpired: exhausted, remainingAfterCall: exhausted ? 0 : bounded.remainingMs(),
    };
  } catch (cause) {
    primary = cause;
    hasPrimary = true;
  } finally {
    observer?.restore();
    process.hrtime.bigint = originalHrtime;
    try { store?.close(); } catch (cause) { restoreError = cause; hasRestoreError = true; }
  }
  if (hasPrimary || hasRestoreError) {
    const cause = hasPrimary ? primary : restoreError;
    response = { schema: 'test.durable-observation-child.v1', pid: process.pid,
      trace: { ...observer?.trace, ...trace },
      fixtureFailure: { name: cause?.name, message: cause?.message ?? String(cause), stack: cause?.stack } };
    process.exitCode = 1;
  }
  process.send(response, error => {
    if (error) process.exitCode = 1;
    process.disconnect();
  });
});
