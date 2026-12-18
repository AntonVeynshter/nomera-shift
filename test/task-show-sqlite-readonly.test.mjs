import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';

const actor = ['--agent-id', 'de623a57-ec1a-4a49-a6cc-5277d331beb2', '--agent', 'Synthetic owner'];

test('CLI task show leaves existing non-WAL SQLite authority byte-identical', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-task-show-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const cli = async (args, exit = 0) => {
    const result = await runCLI([...args, '--project', root], { cwd: root, env: {} });
    assert.equal(result.exitCode, exit);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return JSON.parse(result.output);
  };
  assert.equal((await cli(['init', '--id', 'task-show-readonly-fixture'])).ok, true);
  const id = 'synthetic-show-fixture-record';
  const criterion = 'Read the fixture without changing the SQLite journal.';
  const created = await cli(['task', 'create', ...actor, '--request-id', 'synthetic-show-fixture-seed',
    '--id', id, '--title', 'Read-only fixture', '--acceptance', criterion]);
  assert.equal(created.revision, 1);
  const file = path.join(root, '.nomera-shift', 'coordination.sqlite');
  const writer = new DatabaseSync(file, { allowExtension: false });
  try {
    assert.equal(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(writer.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
  } finally { writer.close(); }
  const original = fs.readFileSync(file);
  const assertUnchanged = () => {
    const reader = new DatabaseSync(file, { readOnly: true, allowExtension: false });
    try {
      assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    } finally { reader.close(); }
    assert.deepEqual(fs.readFileSync(file), original);
    for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(fs.existsSync(file + suffix), false);
  };
  const found = await cli(['task', 'show', id, ...actor]);
  assert.equal(found.task.id, id);
  assert.equal(found.task.revision, 1);
  assert.equal(found.task.state, 'open');
  assert.equal(found.task.title, 'Read-only fixture');
  assert.equal(found.task.acceptance.criterion.description, criterion);
  assert.equal(found.task.assignment, null);
  assert.equal(found.requestId, null);
  assert.equal(found.eventSeq, null);
  assertUnchanged();
  const missing = await cli(['task', 'show', 'synthetic-unknown-record', ...actor], 1);
  assert.equal(missing.error.code, 'TASK_NOT_FOUND');
  assertUnchanged();
});
