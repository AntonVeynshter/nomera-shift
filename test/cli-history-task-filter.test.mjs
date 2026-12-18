import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

async function history(t, args) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-history-filter-1458-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root, { id: 'history-filter-fixture' });
  const queries = [];
  const result = await runCLI(['history', '--project', root, ...args], {
    cwd: root, env: {},
    openStore: async () => ({
      events(query) {
        queries.push(query);
        return { items: [], nextSeq: 0, hasMore: false };
      },
      close() {},
    }),
  });
  return { ...result, value: JSON.parse(result.output), queries };
}

for (const args of [['--task='], ['--task', '']]) {
  test('history rejects an explicitly empty task filter: ' + JSON.stringify(args), async (t) => {
    const result = await history(t, args);
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error?.code, 'ARGUMENT_INVALID');
    assert.deepEqual(result.queries, [], 'invalid task filter must not query unrelated history');
  });
}

test('history preserves a valid task filter and page options', async (t) => {
  const result = await history(t, ['--task', 'task-example', '--after-seq', '0', '--limit', '2']);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.queries, [{ taskId: 'task-example', afterSeq: 0, limit: 2 }]);
  assert.equal(result.value.kind, 'history');
});
