import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lookupAttempt } from '../src/lifecycle.mjs';
import { runIdFor } from '../src/lifecycle-internal.mjs';
import { isExecutionControlError } from '../src/execution-context.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-lookup-primary-')));
  fs.mkdirSync(path.join(root, '.nomera-shift', 'operations'), { recursive: true });
  t.after(() => { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const options = { projectRoot: root, projectId: 'lookup-primary', attemptId: randomUUID() };
  const target = path.join(root, '.nomera-shift', 'operations', runIdFor(options.projectId, options.attemptId));
  let remaining = 100;
  const operationContext = { remainingMs() { assert.equal(this, operationContext); return remaining; } };
  return { options: { ...options, operationContext }, target, expire() { remaining = 0; } };
}

async function capture(invoke) {
  try { return { value: await invoke() }; } catch (error) { return { error }; }
}

for (const boundary of ['missing observation', 'absence diagnostic']) {
  test('lookup retains original ENOENT across expiry at ' + boundary, async t => {
    const f = fixture(t);
    const primary = Object.assign(new Error('Original absent-operation observation'), { code: 'ENOENT' });
    const originalLstat = fs.lstatSync.bind(fs);
    const originalExists = fs.existsSync.bind(fs);
    let missing = 0, diagnostics = 0;
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (typeof file === 'string' && path.resolve(file) === f.target) {
        missing++;
        if (boundary === 'missing observation') f.expire();
        throw primary;
      }
      return originalLstat(file, ...args);
    });
    t.mock.method(fs, 'existsSync', (file, ...args) => {
      if (typeof file === 'string' && path.resolve(file) === f.target) {
        diagnostics++;
        if (boundary === 'absence diagnostic') f.expire();
      }
      return originalExists(file, ...args);
    });
    const observed = await capture(() => lookupAttempt(f.options));
    assert.equal(missing, 1);
    assert.equal(diagnostics, boundary === 'missing observation' ? 0 : 1);
    assert.equal(observed.error, primary, 'the original observation error survives the expired diagnostic phase');
    assert.equal(isExecutionControlError(observed.error.contextError), true);
    assert.equal(observed.error.contextError.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(observed.error.deadlineExceeded, true);
  });
}

test('lookup still reports an ordinarily confirmed absent operation as null', async t => {
  const f = fixture(t);
  assert.equal(await lookupAttempt(f.options), null);
});
