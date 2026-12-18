import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listOutbox, sendOutbox, showOutbox } from '../src/outbox.mjs';

const sender = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'read-close fixture' };
const input = { title: 'Read-close fixture', text: 'One retained synthetic message.\n' };
const testDirectory = fileURLToPath(new URL('.', import.meta.url));

function identity(file) {
  const stat = fs.statSync(file, { bigint: true });
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs };
}

function fixture(t, requestId) {
  const temporary = fs.mkdtempSync(path.join(testDirectory, '.outbox-read-close-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const root = fs.realpathSync.native(temporary);
  const directory = path.join(root, 'OUTBOX');
  fs.mkdirSync(directory);
  const profile = { root, projectId: 'outbox-read-close-fixture',
    outbox: { adapter: 'files', directory, recipient: 'owner', ownerSessionIds: [] } };
  const sent = sendOutbox(profile, input, { actor: sender, requestId });
  assert.equal(sent.ok, true);
  const file = path.join(directory, sent.messageId + '.json');
  return { root, profile, requestId, sent, file,
    bytes: fs.readFileSync(file), identity: identity(file) };
}

function observeCloseFailure(f, operation, { readError, changeInode = false } = {}) {
  const original = {
    openSync: fs.openSync, readSync: fs.readSync,
    fstatSync: fs.fstatSync, closeSync: fs.closeSync,
  };
  const secondary = Object.assign(new Error('Secondary close failure.'), { code: 'EIO' });
  const descriptors = [];
  let closes = 0, reads = 0, identityChanges = 0, threw = false, error;
  try {
    fs.openSync = function (file, ...args) {
      const descriptor = original.openSync.call(fs, file, ...args);
      if (file === f.file) descriptors.push(descriptor);
      return descriptor;
    };
    fs.readSync = function (descriptor, ...args) {
      if (descriptors.includes(descriptor)) {
        reads += 1;
        if (readError !== undefined) throw readError;
      }
      return original.readSync.call(fs, descriptor, ...args);
    };
    fs.fstatSync = function (descriptor, ...args) {
      const value = original.fstatSync.call(fs, descriptor, ...args);
      if (changeInode && descriptors.includes(descriptor) && identityChanges === 0) {
        // Alter only this returned stat object; the real file is untouched.
        value.ino += 1n;
        identityChanges += 1;
      }
      return value;
    };
    fs.closeSync = function (descriptor, ...args) {
      if (!descriptors.includes(descriptor)) return original.closeSync.call(fs, descriptor, ...args);
      closes += 1;
      original.closeSync.call(fs, descriptor, ...args);
      // The real descriptor is closed before the secondary failure is injected.
      throw secondary;
    };
    try { operation(); }
    catch (caught) { threw = true; error = caught; }
  } finally {
    Object.assign(fs, original);
  }

  // Inspect real descriptor state only after restoring hooks. If a future
  // regression leaks one, clean it up without turning that failure into a pass.
  let descriptorClosed = descriptors.length > 0;
  for (const descriptor of new Set(descriptors)) {
    let closed = false;
    try { original.fstatSync.call(fs, descriptor); }
    catch (caught) {
      if (caught.code !== 'EBADF') throw caught;
      closed = true;
    }
    descriptorClosed = descriptorClosed && closed;
    if (!closed) original.closeSync.call(fs, descriptor);
  }
  return { threw, error, secondary, opens: descriptors.length, closes, reads,
    identityChanges, descriptorClosed };
}

function assertRestoredControls(f, observed) {
  assert.equal(observed.opens, 1, 'One target descriptor is opened.');
  assert.equal(observed.closes, 1, 'One target close is attempted.');
  assert.equal(observed.descriptorClosed, true, 'The actual target descriptor is closed.');
  assert.equal(observed.threw, true);
  assert.equal(showOutbox(f.profile, f.sent.messageId, {}, { actor: sender }).ok, true);
  const replay = sendOutbox(f.profile, input, { actor: sender, requestId: f.requestId });
  assert.equal(replay.replayed, true);
  assert.equal(replay.messageId, f.sent.messageId);
  assert.deepEqual(fs.readFileSync(f.file), f.bytes);
  assert.deepEqual(identity(f.file), f.identity);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
}

test('OUTBOX show preserves the exact primary read error when close also fails',
  { concurrency: false }, t => {
    const f = fixture(t, 'read-primary');
    const primary = Object.assign(new Error('Primary read failure.'), { code: 'EACCES' });
    const observed = observeCloseFailure(f,
      () => showOutbox(f.profile, f.sent.messageId, {}, { actor: sender }), { readError: primary });
    assertRestoredControls(f, observed);
    assert.equal(observed.reads, 1);
    assert.strictEqual(observed.error, primary);
  });

test('OUTBOX list preserves its actual identity-check refusal when close also fails',
  { concurrency: false }, t => {
    const f = fixture(t, 'identity-primary');
    const observed = observeCloseFailure(f,
      () => listOutbox(f.profile, {}, { actor: sender }), { changeInode: true });
    assertRestoredControls(f, observed);
    assert.equal(observed.identityChanges, 1);
    assert.equal(observed.reads, 0);
    assert.equal(observed.error.code, 'OUTBOX_MESSAGE_CHANGED');
    assert.equal(observed.error.message, 'The message changed before reading.');
  });

test('OUTBOX same-request replay retains publication-unknown and the primary cause code',
  { concurrency: false }, t => {
    const f = fixture(t, 'replay-primary');
    const primary = Object.assign(new Error('Primary replay read failure.'), { code: 'EACCES' });
    const observed = observeCloseFailure(f,
      () => sendOutbox(f.profile, input, { actor: sender, requestId: f.requestId }),
      { readError: primary });
    assertRestoredControls(f, observed);
    assert.equal(observed.reads, 1);
    assert.equal(observed.error.code, 'OUTBOX_PUBLICATION_UNKNOWN');
    assert.deepEqual(observed.error.details, {
      messageId: f.sent.messageId, requestId: f.requestId,
      mayHavePublished: true, causeCode: primary.code,
    });
  });

test('OUTBOX successful-read close-only EIO remains fatal',
  { concurrency: false }, t => {
    const f = fixture(t, 'close-only');
    const observed = observeCloseFailure(f,
      () => showOutbox(f.profile, f.sent.messageId, {}, { actor: sender }));
    assertRestoredControls(f, observed);
    assert.ok(observed.reads > 0, 'The real read completed before close failed.');
    assert.equal(observed.identityChanges, 0);
    assert.strictEqual(observed.error, observed.secondary);
    assert.equal(observed.error.code, 'EIO');
  });
