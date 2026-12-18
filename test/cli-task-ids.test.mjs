import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-task-ids-'));
  const profile = initializeProject(root, { id: 'task-ids-fixture' });
  const store = openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: true });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const actor = { sessionUuid: randomUUID(), name: 'Task ID worker' };
  const content = 'Task ID artifact\n';
  fs.writeFileSync(path.join(root, 'artifact.txt'), content);
  const createArgs = ['task', 'create', '--title', 'Task ID case', '--acceptance', 'The artifact matches',
    '--artifact', 'artifact.txt', '--sha256', createHash('sha256').update(content).digest('hex')];
  const seed = (id) => {
    store.createTask({ id, title: 'Existing task', acceptance: 'Existing criterion' },
      { actor, requestId: randomUUID() });
    return store.getTask(id);
  };
  const call = async (args, { openStore, control = false } = {}) => {
    const result = await runCLI([...args, '--project', root], {
      cwd: root, env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name },
      openStore,
    });
    assert.ok(Buffer.byteLength(result.output) <= (control ? 65536 : 2048), result.output);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  return { store, seed, call, createArgs };
}

test('ordinary task writes keep S00 request IDs and replay the recorded result once', async t => {
  const f = fixture(t);
  const task = 'created-task-ø';
  const actions = [
    [' entry with spaces ø ', [...f.createArgs, '--id', task]],
    ['a'.repeat(129), ['task', 'claim', task, '--revision', '1']],
    ['🌱'.repeat(100), ['task', 'comment', task, '--text', 'First observation']],
    ['ø'.repeat(200), ['task', 'renew', task, '--progress', 'Progress', '--evidence', 'ref']],
  ];
  for (const [requestId, args] of actions) {
    const beforeRenew = args[1] === 'renew' ? f.store.getTask(task) : null;
    const command = [...args, ...(beforeRenew ? [
      '--revision', String(beforeRenew.revision), '--assignment', beforeRenew.assignment.id,
      '--generation', String(beforeRenew.assignment.generation),
      '--renewal-number', String(beforeRenew.assignment.renewalNumber),
    ] : []), '--request-id', requestId];
    const written = await f.call(command);
    assert.equal(written.exitCode, 0, JSON.stringify(written));
    assert.equal(written.requestId, requestId);
    assert.equal(f.store.getRequest(requestId).result.eventSeq, written.eventSeq);
    const afterWrite = f.store.getTask(task);
    if (beforeRenew) {
      assert.equal(written.eventSeq, null);
      assert.equal(written.revision, beforeRenew.revision);
      assert.equal(afterWrite.revision, beforeRenew.revision);
      assert.equal(written.result.renewalNumber, beforeRenew.assignment.renewalNumber + 1);
      assert.equal(afterWrite.assignment.renewalNumber, beforeRenew.assignment.renewalNumber + 1);
    }
    const replay = await f.call(command);
    assert.equal(replay.exitCode, 0, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.requestId, requestId);
    assert.equal(replay.eventSeq, written.eventSeq);
    if (beforeRenew) {
      assert.deepEqual(replay.result, written.result);
      assert.deepEqual(f.store.getTask(task), afterWrite);
    }
  }
  const [requestId, original] = actions[0];
  const changed = await f.call([...original, '--next', 'Changed intent', '--request-id', requestId]);
  assert.equal(changed.error.code, 'REQUEST_ID_CONFLICT');
  assert.deepEqual(f.store.events().items.map(event => event.action), ['create', 'claim', 'comment']);
  assert.equal(f.store.getTask(task).comments.length, 1);
});

test('invalid request IDs do not dispatch or change unrelated identifier rules', async t => {
  const f = fixture(t);
  for (const requestId of [' ', '🌱'.repeat(100) + 'x']) {
    const invalid = await f.call([...f.createArgs, '--request-id', requestId]);
    assert.equal(invalid.error.code, 'ARGUMENT_INVALID');
  }
  for (const command of [
    ['outbox', 'send', '--title', 'Unused', '--text', 'Unused'], ['role', 'list'],
  ]) {
    const denied = await f.call([...command, '--request-id', 'invalid-operation-id-ø']);
    assert.equal(denied.error.code, 'ARGUMENT_INVALID');
  }
  // Acquisition and launch share the native task request-key domain.
  for (const command of [
    ['role', 'join'],
    ['task', 'start', 'existing', '--command', 'existing-command', '--attempt', 'attempt'],
  ]) {
    const requestId = '  valid-task-key-ø-😀  ';
    const refused = await f.call([...command, '--request-id', requestId]);
    assert.equal(refused.exitCode, 1);
    assert.notEqual(refused.error.code, 'ARGUMENT_INVALID');
    assert.equal(refused.requestId, requestId);
    assert.equal(f.store.getRequest(requestId), null);
  }
  assert.deepEqual(f.store.events().items, []);
});

test('over-budget task/request pairs refuse before opening a Store; close failure retains a fitting receipt', async t => {
  const f = fixture(t);
  const taskId = 't' + '\u0001'.repeat(199);
  const requestId = 'r' + '\u0001'.repeat(199);
  let opens = 0;
  for (const args of [[...f.createArgs, '--id', taskId], ['task', 'comment', taskId, '--text', 'Unused']]) {
    const denied = await f.call([...args, '--request-id', requestId], {
      openStore() { opens++; throw new Error('Must not dispatch.'); }, control: true,
    });
    assert.equal(denied.kind, 'task-operation-control-refusal');
    assert.equal(denied.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
    assert.equal(denied.dispatched, false);
    assert.equal(denied.effect, 'absent');
    assert.equal(denied.requestId, requestId);
    assert.equal(denied.taskId, taskId);
    assert.equal(Object.hasOwn(denied, 'committed'), false);
  }
  assert.equal(opens, 0);
  assert.equal(f.store.getRequest(requestId), null);
  const result = await f.call([...f.createArgs, '--id', 'fits', '--request-id', requestId], {
    openStore(options) {
      opens++;
      const real = openStore(options);
      return { ...real, close() { real.close(); throw new Error('Injected close failure'); } };
    },
  });
  assert.equal(opens, 1);
  assert.equal(result.exitCode, 1);
  assert.equal(result.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(result.committed, true);
  assert.equal(result.requestId, requestId);
  assert.equal(result.taskId, 'fits');
  assert.equal(result.eventSeq, f.store.getRequest(requestId).result.eventSeq);
  assert.equal(f.store.events().items.length, 1);
});


const validIds = [
  ['129 ASCII units', 't'.repeat(129), 'b'.repeat(129)],
  ['200 ASCII units', 'a'.repeat(200), 'b'.repeat(200)],
  ['Cyrillic', 'task-Ж', 'Task:number-Ж-18'],
  ['200 UTF-16 units in supplementary characters', '🟢'.repeat(100), '🟣'.repeat(100)],
  ['unmodified surrounding spaces', ' existing task ', ' new task '],
];

for (const [label, existingId, createdId] of validIds) {
  test('CLI reads and creates exact M02 Task IDs: ' + label, async (t) => {
    const f = fixture(t);
    assert.equal(f.seed(existingId).id, existingId);
    const shown = await f.call(['task', 'show', existingId]);
    assert.equal(shown.exitCode, 0, JSON.stringify(shown));
    assert.equal(shown.task.id, existingId);
    const history = await f.call(['history', '--task', existingId]);
    assert.equal(history.exitCode, 0, JSON.stringify(history));
    assert.equal(history.items.length, 1);
    assert.equal(history.items[0].taskId, existingId);
    const created = await f.call([...f.createArgs, '--id', createdId, '--depends-on', existingId]);
    assert.equal(created.exitCode, 0, JSON.stringify(created));
    const stored = f.store.getTask(createdId);
    assert.equal(stored.id, createdId);
    assert.deepEqual(stored.dependencies, [existingId]);
  });
}

for (const [label, id] of [
  ['empty', ''], ['blank', ' \t '], ['201 ASCII units', 'x'.repeat(201)],
  ['201 UTF-16 units', '🟢'.repeat(100) + 'x'],
]) {
  test('CLI rejects invalid Task IDs without recording mutations: ' + label, async (t) => {
    const f = fixture(t);
    f.seed('existing');
    const before = f.store.events();
    for (const args of [
      ['task', 'show', id], ['history', '--task', id],
      [...f.createArgs, '--id', id],
      [...f.createArgs, '--id', 'new-task', '--depends-on', id],
      ['task', 'wait', id, '--run', 'run-existing', '--next', 'Observe the existing run'],
    ]) {
      const result = await f.call(args);
      assert.equal(result.exitCode, 1, JSON.stringify(args));
      assert.equal(result.error?.code, 'ARGUMENT_INVALID', JSON.stringify(result));
      assert.deepEqual(f.store.events(), before, 'rejected ID must not commit a task or event');
    }
  });
}

test('task wait accepts the same Unicode Task ID and reaches the existing runner boundary', async (t) => {
  const f = fixture(t);
  const id = 'Task:waiting-ø';
  f.seed(id);
  const claimed = await f.call(['task', 'claim', id]);
  assert.equal(claimed.exitCode, 0, JSON.stringify(claimed));
  const before = f.store.getTask(id);
  const waited = await f.call(['task', 'wait', id, '--run', 'run-existing', '--next', 'Observe the existing run']);
  assert.equal(waited.error?.code, 'RUNNER_NOT_CONFIGURED', JSON.stringify(waited));
  assert.deepEqual(f.store.getTask(id), before, 'missing runner must leave the held task unchanged');
});

test('Task ID support leaves assignment, run and attempt ID checks unchanged', async (t) => {
  const f = fixture(t);
  const id = 'existing';
  f.seed(id);
  for (const args of [
    ['task', 'start', id, '--command', 'existing-command', '--attempt', 'invalid-ø-attempt'],
    ['task', 'claim', id, '--assignment', 'x'.repeat(201)],
    ['task', 'wait', id, '--run', 'invalid-ø-run', '--next', 'Observe the existing run'],
  ]) {
    const before = f.store.events();
    const result = await f.call(args);
    assert.equal(result.exitCode, 1, JSON.stringify(args));
    assert.equal(result.error?.code, 'ARGUMENT_INVALID', JSON.stringify(result));
    assert.deepEqual(f.store.events(), before);
  }
});
