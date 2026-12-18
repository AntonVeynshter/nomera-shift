import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendOutbox } from '../src/outbox.mjs';

const sender = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'link-cleanup fixture' };
const input = { title: 'Link cleanup', text: 'The retained message is unchanged.\n' };
const testDirectory = fileURLToPath(new URL('.', import.meta.url));

test('OUTBOX same-request replay survives publisher temporary-link cleanup during its read',
  { concurrency: false }, t => {
    const temporaryRoot = fs.mkdtempSync(path.join(testDirectory, '.outbox-link-cleanup-'));
    t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
    const root = fs.realpathSync.native(temporaryRoot);
    const directory = path.join(root, 'OUTBOX');
    fs.mkdirSync(directory);
    const profile = { root, projectId: 'outbox-link-cleanup-fixture',
      outbox: { adapter: 'files', directory, recipient: 'owner', ownerSessionIds: [] } };
    const requestId = 'publisher-cleanup';
    const sent = sendOutbox(profile, input, { actor: sender, requestId });
    const file = path.join(directory, sent.messageId + '.json');
    const pending = path.join(directory, 'outbox-pending-cleanup.json');
    const bytes = fs.readFileSync(file);

    // Reproduce the publisher's interval between link(final) and unlink(temp).
    // These are real links to one inode; the read result is never substituted.
    fs.linkSync(file, pending);
    const before = fs.statSync(file, { bigint: true });
    assert.equal(before.nlink, 2n);

    const original = { openSync: fs.openSync, readSync: fs.readSync };
    let targetDescriptor, unlinks = 0, replay, failure;
    try {
      fs.openSync = function (openedFile, ...args) {
        const descriptor = original.openSync.call(fs, openedFile, ...args);
        if (openedFile === file) targetDescriptor = descriptor;
        return descriptor;
      };
      fs.readSync = function (descriptor, ...args) {
        const count = original.readSync.call(fs, descriptor, ...args);
        if (descriptor === targetDescriptor && count > 0 && unlinks === 0) {
          fs.unlinkSync(pending);
          unlinks += 1;
        }
        return count;
      };
      replay = sendOutbox(profile, input, { actor: sender, requestId });
    } catch (error) {
      failure = error;
    } finally {
      Object.assign(fs, original);
    }

    assert.equal(unlinks, 1, 'Cleanup happened during the actual target-file read.');
    const after = fs.statSync(file, { bigint: true });
    assert.equal(after.nlink, 1n);
    for (const key of ['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs']) {
      assert.equal(after[key], before[key], key + ' stayed unchanged.');
    }
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(fs.readdirSync(directory), [path.basename(file)]);
    if (failure) throw failure;
    assert.deepEqual(replay, { ...sent, replayed: true });
  });
