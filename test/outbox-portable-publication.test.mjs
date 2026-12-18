import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { sendOutbox } from '../src/outbox.mjs';

const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'portable OUTBOX fixture' };
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-portable-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'OUTBOX');
  fs.mkdirSync(directory);
  return { directory, profile: { root, projectId: 'outbox-portable-fixture',
    outbox: { adapter: 'files', directory: 'OUTBOX', recipient: 'fixture', ownerSessionIds: [actor.sessionUuid] } } };
}

test('OUTBOX publishes and replays immutable content without hard-link support', t => {
  const { directory, profile } = fixture(t);
  const input = { title: 'Portable message', text: 'Hello, world\r\nA complete immutable message.' };
  const requestId = 'portable-publication';
  const originalLink = fs.linkSync;
  t.mock.method(fs, 'linkSync', function (source, destination) {
    if (path.dirname(path.resolve(destination)) === directory) {
      throw Object.assign(new Error('This filesystem does not support hard links.'), { code: 'ENOTSUP' });
    }
    return originalLink.call(fs, source, destination);
  });

  const first = sendOutbox(profile, input, { actor, requestId });
  assert.equal(first.ok, true);
  assert.equal(first.written, true);
  assert.equal(first.replayed, false);
  const file = path.join(directory, first.messageId + '.json');
  const bytes = fs.readFileSync(file);
  const record = JSON.parse(bytes);
  assert.equal(record.title, input.title);
  assert.equal(record.text, input.text);
  assert.equal(record.messageId, first.messageId);
  assert.equal(record.requestId, requestId);
  assert.equal(first.bytes, bytes.length);

  const replay = sendOutbox(profile, input, { actor, requestId });
  assert.equal(replay.replayed, true);
  assert.equal(replay.messageId, first.messageId);
  assert.equal(replay.createdAt, first.createdAt);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.throws(() => sendOutbox(profile, { ...input, text: input.text + ' changed' }, { actor, requestId }),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(directory), [first.messageId + '.json']);
});

test('OUTBOX reservation contention is reconciled with the original request', t => {
  const { directory, profile } = fixture(t);
  const input = { title: 'One winner', text: 'One immutable body.' };
  const requestId = 'reservation-contention';
  const originalRename = fs.renameSync;
  let entered = false, contender, reservationBefore, reservationAfter, finalAbsent;
  t.mock.method(fs, 'renameSync', function (source, destination) {
    if (!entered && path.dirname(path.resolve(destination)) === directory) {
      entered = true;
      reservationBefore = fs.readFileSync(destination + '.lock');
      try { sendOutbox(profile, input, { actor, requestId }); }
      catch (error) { contender = error; }
      reservationAfter = fs.readFileSync(destination + '.lock');
      finalAbsent = !fs.existsSync(destination);
    }
    return originalRename.call(fs, source, destination);
  });

  const winner = sendOutbox(profile, input, { actor, requestId });
  assert.equal(entered, true);
  assert.equal(contender?.code, 'OUTBOX_PUBLICATION_UNKNOWN');
  assert.equal(contender.details.messageId, winner.messageId);
  assert.equal(contender.details.requestId, requestId);
  assert.equal(finalAbsent, true);
  assert.deepEqual(reservationAfter, reservationBefore);
  assert.equal(winner.written, true);
  assert.equal(winner.replayed, false);
  const file = path.join(directory, winner.messageId + '.json');
  const bytes = fs.readFileSync(file);
  const replay = sendOutbox(profile, input, { actor, requestId });
  assert.equal(replay.replayed, true);
  assert.equal(replay.messageId, winner.messageId);
  assert.equal(replay.createdAt, winner.createdAt);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(directory), [winner.messageId + '.json']);
});

test('OUTBOX retains a known publication when the original budget expires after rename', t => {
  const { directory, profile } = fixture(t);
  const input = { title: 'Known publication', text: 'The completed rename remains a fact.' };
  const requestId = 'post-publication-budget';
  let remaining = 10000, renamed = false;
  const operationContext = { remainingMs: () => remaining };
  const originalRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', function (source, destination) {
    const result = originalRename.call(fs, source, destination);
    if (path.dirname(path.resolve(destination)) === directory) {
      renamed = true;
      remaining = 0;
    }
    return result;
  });

  const receipt = sendOutbox(profile, input, { actor, requestId, operationContext });
  assert.equal(renamed, true);
  assert.equal(receipt.written, true);
  assert.equal(receipt.replayed, false);
  assert.equal(receipt.warning?.code, 'RUN_DEADLINE_EXCEEDED');
  const file = path.join(directory, receipt.messageId + '.json');
  const bytes = fs.readFileSync(file);
  assert.equal(JSON.parse(bytes).text, input.text);
  assert.throws(() => sendOutbox(profile, input, { actor, requestId, operationContext }),
    { code: 'RUN_DEADLINE_EXCEEDED' });
  const replay = sendOutbox(profile, input, { actor, requestId });
  assert.equal(replay.replayed, true);
  assert.equal(replay.messageId, receipt.messageId);
  assert.equal(replay.createdAt, receipt.createdAt);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(directory), [receipt.messageId + '.json']);
});
