import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

function temporaryProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-existing-authority-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function call(root, args, options = {}) {
  const result = await runCLI([...args, '--project', root], { cwd: root, env: {}, ...options });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { exitCode: result.exitCode, ...JSON.parse(result.output) };
}

test('malformed resume operands cannot open an existing cold authority', async t => {
  const taskId = 'resume-key-ø-😀';
  const arityError = 'The command requires the task ID.';
  const idError = 'task ID must be nonblank and contain at most 200 UTF-16 code units.';
  const cases = [
    ['extra', [taskId, 'extra'], arityError],
    ['missing', [], arityError],
    ['empty', [''], idError],
    ['whitespace', [' \t '], idError],
    ['overlong', ['t'.repeat(201)], idError],
  ];
  for (const [name, operands, message] of cases) await t.test(name, async t => {
    const root = temporaryProject(t);
    const profile = initializeProject(root, { id: 'resume-input-fixture' });
    const actor = { sessionUuid: randomUUID(), name: 'Resume input fixture' };
    const store = openStore({ ...taskStoreOptions(profile), initialize: true });
    let held;
    try {
      store.createTask({ id: taskId, title: 'Preserve the resume authority', acceptance: 'Inspect the existing run' },
        { actor, requestId: 'create-fixture' });
      const created = store.getTask(taskId);
      store.claimTask(taskId, {}, { actor, requestId: 'claim-fixture', expectedRevision: created.revision,
        assignmentId: null, assignmentGeneration: created.assignmentGeneration });
      held = store.getTask(taskId);
    } finally { store.close(); }
    const cold = new DatabaseSync(profile.dbPath);
    try { assert.equal(cold.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
    finally { cold.close(); }
    const before = fs.readFileSync(profile.dbPath);
    let opens = 0;
    const result = await call(root, ['task', 'resume', ...operands,
      '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', 'resume-input-' + name,
      '--revision', String(held.revision), '--assignment', held.assignment.id,
      '--generation', String(held.assignmentGeneration)], {
      openStore(options) { opens++; return openStore(options); },
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.error?.code, 'ARGUMENT_INVALID');
    assert.equal(result.error.message, message);
    const reader = new DatabaseSync(profile.dbPath, { readOnly: true });
    let mode;
    try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { reader.close(); }
    assert.deepEqual({ opens, mode, unchanged: fs.readFileSync(profile.dbPath).equals(before) },
      { opens: 0, mode: 'delete', unchanged: true });
  });
});

test('CLI reads and recovery preserve a missing task authority instead of creating an empty one', async (t) => {
  const sessionId = randomUUID();
  const cases = [
    ['task next', ['task', 'next']],
    ['task show', ['task', 'show', 'previous-task']],
    ['request show', ['request', 'show', 'previous-request']],
    ['history', ['history']],
    ['task resume', ['task', 'resume', 'previous-task', '--agent-id', sessionId,
      '--agent', 'Recovery fixture', '--request-id', 'inspect-existing-run']],
  ];
  for (const [name, args] of cases) await t.test(name, async (t) => {
    const root = temporaryProject(t);
    const profile = initializeProject(root, { id: 'missing-authority-fixture', ...beadsOptions() });
    const profileFile = path.join(profile.privateRoot, 'profile.json');
    const beforeProfile = fs.readFileSync(profileFile);
    const beforeRoot = fs.readdirSync(root).sort();
    const beforePrivate = fs.readdirSync(profile.privateRoot).sort();
    assert.equal(fs.existsSync(profile.dbPath), false);

    const result = await call(root, args);

    assert.equal(result.exitCode, 1);
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(profile.dbPath), false, 'a read or recovery must not initialize a replacement authority');
    assert.deepEqual(fs.readdirSync(root).sort(), beforeRoot);
    assert.deepEqual(fs.readdirSync(profile.privateRoot).sort(), beforePrivate);
    assert.deepEqual(fs.readFileSync(profileFile), beforeProfile);
  });
});

test('explicit CLI init/create and reads of the existing task and request keep working', async (t) => {
  const root = temporaryProject(t);
  const initArgs = ['init', '--id', 'existing-authority-fixture'];
  const initialized = await call(root, initArgs);
  assert.equal(initialized.exitCode, 0);
  assert.equal(initialized.ok, true);

  const created = await call(root, ['task', 'create', '--id', 'retained-task',
    '--title', 'Retain the original task', '--acceptance', 'The existing card and receipt stay discoverable.',
    '--agent-id', randomUUID(), '--agent', 'Creation fixture', '--request-id', 'retained-create']);
  assert.equal(created.exitCode, 0);
  assert.equal(created.taskId, 'retained-task');

  const shown = await call(root, ['task', 'show', 'retained-task']);
  assert.equal(shown.exitCode, 0);
  assert.equal(shown.task.id, created.taskId);
  assert.equal(shown.task.revision, created.revision);
  assert.equal(shown.task.state, 'open');
  const request = await call(root, ['request', 'show', 'retained-create']);
  assert.equal(request.exitCode, 0);
  assert.equal(request.kind, 'committed-request');
  assert.equal(request.target.kind, 'task');
  assert.equal(request.target.id, created.taskId);
  const next = await call(root, ['task', 'next']);
  assert.equal(next.exitCode, 0);
  assert.equal(next.task.id, created.taskId);
});
