import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t, ids = ['batch-ø 1', 'a'.repeat(129), '📘'.repeat(100)], taskId) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-request-id-cli-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'plain-receipt' });
  const actor = { sessionUuid: randomUUID(), name: 'Receipt fixture' };
  const writer = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  const originals = new Map();
  try {
    for (const [i, requestId] of ids.entries()) {
      const id = taskId ?? 'record-' + i;
      const result = writer.createTask({ id, title: 'Initial', acceptance: 'Check the receipt.' },
        { actor, requestId });
      const initial = writer.getTask(id);
      assert.equal(initial.title, 'Initial');
      assert.equal(initial.revision, result.revision);
      originals.set(requestId, result);
      writer.editTask(id, { title: 'Later' }, { actor, requestId: 'edit-' + i,
        expectedRevision: result.revision, assignmentId: null,
        assignmentGeneration: result.result.assignmentGeneration });
      const later = writer.getTask(id);
      assert.equal(later.title, 'Later');
      assert.ok(later.revision > result.revision);
    }
  } finally { writer.close(); }
  async function lookup(requestId, extra = [], expectedExit = 0) {
    const { output, exitCode } = await runCLI(['request', 'show', requestId, '--project', root, ...extra],
      { cwd: root, env: {} });
    assert.equal(exitCode, expectedExit, output);
    assert.ok(Buffer.byteLength(output, 'utf8') <= 2048, 'CLI bytes: ' + Buffer.byteLength(output, 'utf8'));
    return JSON.parse(output);
  }
  return { lookup, originals };
}

test('ordinary and paged CLI receipt reads accept the same Unicode and long request IDs', async t => {
  const { lookup, originals } = fixture(t);
  for (const [requestId, original] of originals) {
    const page = await lookup(requestId, ['--offset', '0']);
    assert.equal(page.kind, 'request-receipt-page');
    assert.equal(page.requestId, requestId);
    const plain = await lookup(requestId);
    assert.equal(plain.kind, 'committed-request');
    assert.equal(plain.requestId, requestId);
    assert.equal(plain.eventSeq, original.eventSeq);
    assert.deepEqual(plain.target, original.target);
    assert.equal(plain.revision, original.revision);
    assert.deepEqual(plain.result, original.result);
    assert.equal(plain.digest, original.digest);
    assert.equal(Object.hasOwn(plain, 'task'), false);
    assert.equal(Object.hasOwn(plain, 'chunk'), false);
  }
});

test('plain receipt lookup distinguishes absent IDs from blank or over-limit IDs', async t => {
  const { lookup } = fixture(t);
  for (const id of ['', ' \t ', '📘'.repeat(100) + 'x']) {
    assert.equal((await lookup(id, [], 1)).error.code, 'ARGUMENT_INVALID');
  }
  const missing = await lookup('batch-ø 2', [], 1);
  assert.equal(missing.error.code, 'REQUEST_NOT_FOUND');
  assert.equal(missing.requestId, 'batch-ø 2');
});

test('two long escaped identifiers retain a bounded route to the exact committed receipt', async t => {
  const requestId = 'R' + '\u0001'.repeat(199);
  const taskId = 'T' + '\u0002'.repeat(199);
  const { lookup, originals } = fixture(t, [requestId], taskId);
  const original = originals.get(requestId);
  const response = await lookup(requestId, [], 1);
  assert.equal(response.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
  assert.equal(response.committed, true);
  assert.equal(response.requestId, requestId);
  assert.equal(response.eventSeq, original.eventSeq);
  assert.equal(response.revision, original.revision);
  assert.match(response.next, /--offset 0/);
  const page = await lookup(requestId, ['--offset', '0']);
  assert.equal(page.kind, 'request-receipt-page');
  assert.equal(page.requestId, requestId);
  assert.ok(page.chunk.length > 0);
});
