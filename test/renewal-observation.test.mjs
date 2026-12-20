import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { initializeProject } from '../src/profile-composition.mjs';
import { runCLI } from '../src/cli.mjs';
import { formatBounded } from '../src/format.mjs';
import { projectTaskMetadata } from '../src/task-metadata.mjs';

const projectId = 'renewal-observation';
const expiresAt = '2040-01-02T03:04:05.006Z';
const holder = { sessionUuid: randomUUID(), name: 'Worker' };
const assignment = { id: 'held', generation: 3, holder, expiresAt, preparation: true };
function task(fields) {
  return { id: 'known', projectId, revision: 7, state: 'in_progress', assignmentGeneration: 3,
    assignment: { ...assignment, ...fields }, run: null, title: 'Read an existing responsibility', comments: [] };
}

test('CLI task views carry the observed number, not revision, generation or a guessed legacy zero', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-renewal-view-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  initializeProject(root, { id: projectId });
  for (const renewalNumber of [undefined, 0, 51, Number.MAX_SAFE_INTEGER]) {
    const current = task(renewalNumber === undefined ? {} : { renewalNumber });
    const before = structuredClone(current);
    for (const args of [['show', current.id], ['next']]) {
      let reads = 0;
      const read = () => { reads++; return current; };
      const result = await runCLI(['task', ...args, '--project', root], { cwd: root, env: {},
        openStore: () => ({ readSnapshot: work => work(), handoffs: () => [], getTask: read, nextTask: read, close() {} }) });
      assert.equal(result.exitCode, 0, result.output);
      assert.equal(reads, 1);
      assert.ok(Buffer.byteLength(result.output) <= 2048);
      const seen = JSON.parse(result.output).task.assignment;
      assert.equal(Object.hasOwn(seen, 'renewalNumber'), renewalNumber !== undefined);
      assert.equal(seen.renewalNumber, renewalNumber);
      assert.equal(seen.expiresAt, expiresAt);
      assert.equal(seen.generation, 3);
    }
    assert.deepEqual(current, before);
  }
});

test('the essential reply retains both the original renewal number and its exact expiry', () => {
  const current = task({ renewalNumber: 0 });
  current.title = 'Title '.repeat(1000);
  current.comments = [1, 2, 3].map(() => ({ id: 'q-' + randomUUID(), kind: 'question',
    text: 'Which assignment? '.repeat(80), readBy: [] }));
  current.run = { runId: randomUUID(), state: 'completed' };
  current.evidence = 'verification:' + randomUUID();
  current.lastVerified = { at: expiresAt };
  const reply = formatBounded({ ok: true, task: current, requestId: randomUUID(), replayed: true },
    { maxBytes: 1024, writeDetail: () => 'details:' + randomUUID() });
  assert.ok(Buffer.byteLength(reply) <= 1024);
  const view = JSON.parse(reply);
  assert.equal(view.replayed, true);
  assert.equal(Object.hasOwn(view.task, 'title'), false);
  assert.equal(view.task.assignment.renewalNumber, 0);
  assert.equal(view.task.assignment.expiresAt, expiresAt);
  assert.equal(view.task.assignment.preparation, true);
});

test('metadata rejects invalid observed numbers rather than presenting usable renewal coordinates', () => {
  for (const renewalNumber of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '0', null]) {
    const current = task({ renewalNumber });
    assert.throws(() => projectTaskMetadata(current, { projectId, taskId: current.id }),
      { code: 'TASK_METADATA_INVALID' });
  }
});
