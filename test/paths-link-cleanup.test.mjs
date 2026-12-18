import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { readJsonFile, readJsonSnapshot, hashFileSnapshot } from '../src/paths.mjs';

for (const [readerName, read] of [['JSON file', readJsonFile], ['JSON snapshot', readJsonSnapshot], ['file hash', hashFileSnapshot]]) {
  for (const cleanupPhase of ['open', 'read']) {
    test(`${readerName} read survives publisher temporary-link cleanup during ${cleanupPhase}`,
      { concurrency: false }, t => {
        const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-json-link-cleanup-'));
        t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
        const root = fs.realpathSync.native(temporaryRoot);
        const pending = path.join(root, 'pending.json');
        const file = path.join(root, 'record.json');
        const value = { state: 'reserved', runId: 'one-published-run' };
        const bytes = Buffer.from(JSON.stringify(value) + '\n');
        fs.writeFileSync(pending, bytes);
        fs.linkSync(pending, file);
        const before = fs.statSync(file, { bigint: true });
        assert.equal(before.nlink, 2n);

        const original = { openSync: fs.openSync, readSync: fs.readSync };
        let targetDescriptor, unlinks = 0, result, failure;
        const cleanup = () => {
          fs.unlinkSync(pending);
          unlinks += 1;
        };
        try {
          fs.openSync = function (openedFile, ...args) {
            const descriptor = original.openSync.call(fs, openedFile, ...args);
            if (openedFile === file) {
              targetDescriptor = descriptor;
              if (cleanupPhase === 'open') cleanup();
            }
            return descriptor;
          };
          fs.readSync = function (descriptor, ...args) {
            const count = original.readSync.call(fs, descriptor, ...args);
            if (descriptor === targetDescriptor && cleanupPhase === 'read' && count > 0 && unlinks === 0) cleanup();
            return count;
          };
          result = read(file, { root, maxBytes: bytes.length });
        } catch (error) {
          failure = error;
        } finally {
          Object.assign(fs, original);
        }

        assert.equal(unlinks, 1, 'Only the publisher temporary link was removed during the real read.');
        const after = fs.statSync(file, { bigint: true });
        assert.equal(after.nlink, 1n);
        for (const key of ['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs']) {
          assert.equal(after[key], before[key], key + ' stayed unchanged.');
        }
        assert.deepEqual(fs.readFileSync(file), bytes);
        assert.deepEqual(fs.readdirSync(root), ['record.json']);
        if (failure) throw failure;
        if (readerName === 'file hash') {
          assert.equal(result.bytes, bytes.length);
          assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
        } else {
          assert.deepEqual(readerName === 'JSON snapshot' ? result.value : result, value);
        }
      });
  }
}
