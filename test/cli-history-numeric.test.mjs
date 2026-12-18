import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-history-numeric-6239-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = initializeProject(root, { id: 'history-numeric-fixture' });
  const profilePath = path.join(profile.privateRoot, 'profile.json');
  const profileBefore = fs.readFileSync(profilePath);
  return async (args, page = { items: [], nextSeq: 0, hasMore: false }) => {
    let storeOpens = 0, storeCloses = 0;
    const queries = [];
    const result = await runCLI(['history', '--project', root, ...args], {
      cwd: root, env: {},
      openStore: async () => {
        storeOpens++;
        return {
          events(query) { queries.push(query); return page; },
          close() { storeCloses++; },
        };
      },
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    assert.ok(result.output.endsWith('\n'));
    assert.equal(fs.existsSync(profile.dbPath), false, 'the synthetic fixture never opens real storage');
    assert.deepEqual(fs.readFileSync(profilePath), profileBefore);
    return { ...result, value: JSON.parse(result.output), queries, storeOpens, storeCloses };
  };
}

for (const [name, args] of [
  ['after-seq equals', ['--after-seq=']],
  ['after-seq separate', ['--after-seq', '']],
  ['limit equals', ['--limit=']],
  ['limit separate', ['--limit', '']],
]) {
  test('history rejects an explicitly empty numeric option: ' + name, async (t) => {
    const call = fixture(t);
    const result = await call(args);
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error?.code, 'ARGUMENT_INVALID');
    assert.deepEqual(result.queries, [], 'invalid numeric input must not dispatch history');
    assert.equal(result.storeOpens, 1, 'history validation follows existing store binding');
    assert.equal(result.storeCloses, 1);
  });
}

test('history retains rejection of nonempty invalid numbers and an out-of-range limit', async (t) => {
  const call = fixture(t);
  for (const args of [['--after-seq', 'no'], ['--limit', 'no'], ['--limit', '0']]) {
    const result = await call(args);
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error?.code, 'ARGUMENT_INVALID');
    assert.deepEqual(result.queries, []);
    assert.equal(result.storeOpens, 1);
    assert.equal(result.storeCloses, 1);
  }
});

test('history omission retains its default query', async (t) => {
  const result = await fixture(t)([]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.queries, [{ limit: 20 }]);
  assert.equal(result.value.kind, 'history');
  assert.equal(result.value.nextSeq, 0);
  assert.equal(result.value.hasMore, false);
  assert.equal(result.storeOpens, 1);
  assert.equal(result.storeCloses, 1);
});

test('history preserves explicit zero cursor and a valid limit', async (t) => {
  const result = await fixture(t)(['--after-seq', '0', '--limit', '2']);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.queries, [{ afterSeq: 0, limit: 2 }]);
  assert.equal(result.storeCloses, 1);
});

test('history preserves the service continuation cursor for the next request', async (t) => {
  const call = fixture(t);
  const firstPage = { items: [{ seq: 43, taskId: 'fixture-task' }], nextSeq: 43, hasMore: true };
  const first = await call(['--after-seq', '40', '--limit', '1'], firstPage);
  assert.equal(first.exitCode, 0);
  assert.deepEqual(first.queries, [{ afterSeq: 40, limit: 1 }]);
  assert.deepEqual(first.value.items, firstPage.items);
  assert.equal(first.value.nextSeq, firstPage.nextSeq);
  assert.equal(first.value.hasMore, true);
  const finalPage = { items: [], nextSeq: 43, hasMore: false };
  const next = await call(['--after-seq', String(first.value.nextSeq), '--limit', '1'], finalPage);
  assert.equal(next.exitCode, 0);
  assert.deepEqual(next.queries, [{ afterSeq: 43, limit: 1 }]);
  assert.equal(next.value.nextSeq, 43);
  assert.equal(next.value.hasMore, false);
});
