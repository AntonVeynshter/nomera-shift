import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sendOutbox } from '../src/outbox.mjs';

const actor = { sessionUuid: 'b94f1499-00a9-419c-8f38-124bb12b7012', name: 'OUTBOX error fixture' };
const input = { title: 'Temporary record error fixture', text: 'Preserve the original failure.\n' };
const fault = code => Object.assign(new Error('Injected temporary-file ' + code), { code });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-primary-'));
  const directory = path.join(root, 'OUTBOX');
  fs.mkdirSync(directory);
  const original = Object.fromEntries(
    ['openSync', 'closeSync', 'writeSync', 'fsyncSync'].map(name => [name, fs[name]]),
  );
  const outstanding = new Set();
  t.after(() => {
    t.mock.restoreAll();
    for (const descriptor of outstanding) original.closeSync(descriptor);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const profile = { root, projectId: 'outbox-primary-error-fixture',
    outbox: { adapter: 'files', directory, recipient: 'fixture-owner', ownerSessionIds: [] } };
  return { directory, original, outstanding, send: requestId =>
    sendOutbox(profile, input, { actor, requestId }) };
}

function inject(t, f, { writeError, syncError, closeError }) {
  const observed = { descriptor: null, active: false, writes: 0, syncs: 0, closes: 0 };
  t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
    const descriptor = f.original.openSync(file, flags, ...rest);
    if (flags === 'wx' && typeof file === 'string' && path.dirname(file) === f.directory &&
        path.basename(file).startsWith('.om-') && file.endsWith('.tmp')) {
      assert.equal(observed.descriptor, null, 'the send creates one owned temporary descriptor');
      observed.descriptor = descriptor;
      observed.active = true;
      f.outstanding.add(descriptor);
    }
    return descriptor;
  });
  t.mock.method(fs, 'writeSync', (file, ...args) => {
    if (observed.active && file === observed.descriptor) {
      observed.writes++;
      if (writeError) throw writeError;
    }
    return f.original.writeSync(file, ...args);
  });
  t.mock.method(fs, 'fsyncSync', descriptor => {
    if (observed.active && descriptor === observed.descriptor) {
      observed.syncs++;
      if (syncError) throw syncError;
    }
    return f.original.fsyncSync(descriptor);
  });
  t.mock.method(fs, 'closeSync', descriptor => {
    if (!observed.active || descriptor !== observed.descriptor) return f.original.closeSync(descriptor);
    observed.closes++;
    // A close error does not promise that its fd remains open. Close the real
    // fixture descriptor first; a later reuse of its number must stay untouched.
    f.original.closeSync(descriptor);
    observed.active = false;
    f.outstanding.delete(descriptor);
    if (closeError) throw closeError;
  });
  return observed;
}

for (const stage of ['write', 'sync']) {
  for (const closeFails of [false, true]) {
    test('OUTBOX preserves the exact ' + stage + ' error when close ' + (closeFails ? 'also fails' : 'succeeds'), t => {
      const f = fixture(t);
      const primary = fault(stage === 'write' ? 'ENOSPC' : 'EIO');
      const secondary = closeFails ? fault('EBADF') : undefined;
      const observed = inject(t, f, {
        ...(stage === 'write' ? { writeError: primary } : { syncError: primary }),
        closeError: secondary,
      });
      assert.throws(() => f.send(stage + '-close-' + closeFails), error => {
        assert.equal(error, primary, 'preserve the exact primary Error object, code and stack');
        return true;
      });
      assert.equal(observed.writes, 1);
      assert.equal(observed.syncs, stage === 'write' ? 0 : 1);
      assert.equal(observed.closes, 1, 'attempt the owned descriptor close once');
      assert.equal(observed.active, false);
      assert.deepEqual(fs.readdirSync(f.directory), [], 'cleanup removes the owned temporary record and reservation; nothing is published');
    });
  }
}

test('OUTBOX refuses publication on a standalone temporary close failure', t => {
  const f = fixture(t);
  const closeError = fault('EIO');
  const observed = inject(t, f, { closeError });
  assert.throws(() => f.send('close-only-failure'), error => {
    assert.equal(error, closeError);
    return true;
  });
  assert.deepEqual([observed.writes, observed.syncs, observed.closes], [1, 1, 1]);
  assert.equal(observed.active, false);
  assert.deepEqual(fs.readdirSync(f.directory), [], 'successful write and sync do not excuse a failed mandatory close');
});

test('OUTBOX still publishes one complete message after successful temporary write, sync and close', t => {
  const f = fixture(t);
  const observed = inject(t, f, {});
  const result = f.send('temporary-success');
  assert.equal(result.ok, true);
  assert.equal(result.replayed, false);
  assert.equal(Object.hasOwn(result, 'cleanupPending'), false);
  assert.deepEqual([observed.writes, observed.syncs, observed.closes], [1, 1, 1]);
  assert.equal(observed.active, false);
  assert.deepEqual(fs.readdirSync(f.directory), [result.messageId + '.json']);
  const record = JSON.parse(fs.readFileSync(path.join(f.directory, result.messageId + '.json'), 'utf8'));
  assert.equal(record.text, input.text);
  assert.equal(record.title, input.title);
  assert.equal(record.requestId, 'temporary-success');
});
