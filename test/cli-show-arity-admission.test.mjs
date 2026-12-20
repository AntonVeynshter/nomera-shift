import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-show-arity-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'show-arity-admission' });
  return { root, dbPath: profile.dbPath };
}

for (const [name, operands] of [
  ['missing task ID', []],
  ['extra task operand', ['show-task', 'unexpected']],
]) {
  test('task show rejects ' + name + ' before opening its reader', async t => {
    const { root, dbPath } = fixture(t);
    let opens = 0;
    let closes = 0;
    const response = await runCLI(['task', 'show', ...operands, '--project', root], {
      cwd: root, env: {},
      openStore() {
        opens += 1;
        return { close() { closes += 1; } };
      },
    });
    const reply = JSON.parse(response.output);
    t.diagnostic(JSON.stringify({ opens, closes, error: reply.error?.code,
      databaseExists: fs.existsSync(dbPath) }));
    assert.equal(response.exitCode, 1);
    assert.equal(reply.error?.code, 'ARGUMENT_INVALID');
    assert.equal(reply.error?.message, 'The command requires the task ID.');
    assert.equal(opens, 0, 'Malformed show must not open a Store reader.');
    assert.equal(closes, 0);
    assert.equal(fs.existsSync(dbPath), false);
  });
}

test('valid task show opens a reader, reads the exact task and closes once', async t => {
  const { root, dbPath } = fixture(t);
  const calls = [];
  let options;
  const task = { id: 'show-task', title: 'Own show fixture', status: 'OPEN', revision: 7, priority: 2 };
  const response = await runCLI(['task', 'show', task.id, '--project', root], {
    cwd: root, env: {},
    openStore(value) {
      options = value;
      calls.push('open');
      return {
        readSnapshot(read) { return read(); },
        handoffs() { return []; },
        getTask(id) { calls.push('getTask:' + id); return task; },
        close() { calls.push('close'); },
      };
    },
  });
  const reply = JSON.parse(response.output);
  assert.equal(response.exitCode, 0);
  assert.equal(reply.ok, true);
  assert.equal(reply.task.id, task.id);
  assert.equal(reply.task.revision, task.revision);
  assert.equal(options.readOnly, true);
  assert.equal(options.initialize, false);
  assert.deepEqual(calls, ['open', 'getTask:show-task', 'close']);
  assert.equal(fs.existsSync(dbPath), false);
});

test('task show retains the existing identity refusal before arity and backend', async t => {
  const { root, dbPath } = fixture(t);
  let opens = 0;
  const response = await runCLI(['task', 'show', '--agent-id', 'not-a-uuid', '--project', root], {
    cwd: root, env: {},
    openStore() { opens += 1; throw new Error('Identity refusal must precede Store opening.'); },
  });
  const reply = JSON.parse(response.output);
  assert.equal(response.exitCode, 1);
  assert.equal(reply.error?.code, 'AGENT_ID_REQUIRED');
  assert.equal(reply.error?.message, 'Provide your session UUID with --agent-id or NOMERA_SHIFT_SESSION_ID.');
  assert.equal(opens, 0);
  assert.equal(fs.existsSync(dbPath), false);
});
