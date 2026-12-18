import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const NOW = 2000000000000; // Ahead of the real native commit deadline clock.

function fixture(t, roles = [{ id: 'configured-role', capacity: 2 }]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-task-claim-role-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'task-claim-role-fixture' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configure = (nextRoles) => {
    const current = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    if (nextRoles === undefined) delete current.roles;
    else current.roles = nextRoles;
    fs.writeFileSync(profileFile, JSON.stringify(current));
  };
  configure(roles);
  const actor = { id: randomUUID(), name: 'First fixture worker' };
  const second = { id: randomUUID(), name: 'Second fixture worker' };
  const factory = options => openStore({ ...options, now: () => NOW });
  factory({ ...profile, initialize: true }).close();
  const call = async (args, who = actor) => {
    let taskReads = 0;
    const result = await runCLI([...args, '--project', root], { cwd: root,
      env: { NOMERA_SHIFT_SESSION_ID: who.id, NOMERA_SHIFT_AGENT: who.name },
      openStore: options => {
        const store = factory(options);
        const getTask = store.getTask.bind(store);
        // Count only public CLI prereads; the real mutation and its CAS remain.
        store.getTask = (...args) => { taskReads += 1; return getTask(...args); };
        return store;
      } });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output), taskReads };
  };
  const create = async (id, { role = null, resource = null } = {}) => {
    const result = await call(['task', 'create', '--id', id, '--title', id,
      '--acceptance', 'Review the fixture output', '--request-id', 'create-' + id,
      ...(role === null ? [] : ['--role', role]),
      ...(resource === null ? [] : ['--resource', resource])]);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result;
  };
  const read = work => {
    const store = factory(profile);
    try { return work(store); } finally { store.close(); }
  };
  const snapshot = id => read(store => ({
    task: store.getTask(id), events: store.events({ taskId: id }),
  }));
  const receipt = id => read(store => store.getRequest(id));
  const claimEvent = (id, requestId) => {
    const original = receipt(requestId).result;
    const event = snapshot(id).events.items.find(item => item.seq === original.eventSeq);
    assert.ok(event, 'The original claim event remains in native history.');
    assert.equal(event.taskId, id);
    assert.equal(event.action, 'claim');
    assert.equal(event.details.requestId, requestId);
    assert.equal(event.afterRevision, original.revision);
    return event;
  };
  return { root, actor, second, configure, call, create, snapshot, receipt, claimEvent };
}

test('direct task claim refuses an unconfigured named role without changing task or history', async t => {
  const f = fixture(t, []);
  // Retain legacy work created before the project configured its role registry.
  await f.create('unknown-role-task', { role: 'unconfigured-role' });
  f.configure([{ id: 'configured-role', capacity: 2 }]);
  const before = f.snapshot('unknown-role-task');
  const result = await f.call(['task', 'claim', 'unknown-role-task', '--revision', '1', '--request-id', 'claim-unknown']);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.exitCode, 1);
  assert.equal(result.error.code, 'ROLE_NOT_FOUND');
  assert.equal(result.taskReads, 1);
  assert.deepEqual(f.snapshot('unknown-role-task'), before);
  assert.equal(f.receipt('claim-unknown'), null);
});

test('direct task claims retain configured and roleless work', async t => {
  const f = fixture(t);
  for (const [id, role] of [['known-role-task', 'configured-role'], ['roleless-task', null]]) {
    await f.create(id, { role });
    const result = await f.call(['task', 'claim', id, '--request-id', 'claim-' + id,
      ...(role === null ? [] : ['--revision', '1'])]);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.taskReads, 1);
    const original = f.claimEvent(id, 'claim-' + id);
    assert.equal(original.beforeRevision, 1);
    assert.equal(original.details.assignmentBefore, null);
    assert.equal(original.details.assignmentGenerationBefore, 0);
    const actual = f.snapshot(id).task;
    assert.equal(actual.role, role);
    assert.equal(actual.state, 'in_progress');
    assert.equal(actual.assignmentGeneration, 1);
    assert.equal(actual.assignment.generation, 1);
    assert.equal(actual.assignment.holder.sessionUuid, f.actor.id);
  }
});

test('direct task claims retain named work when no role catalogue is configured', async t => {
  for (const [name, roles] of [['absent', undefined], ['empty', []]]) {
    await t.test(name, async t => {
      const f = fixture(t);
      f.configure(roles);
      await f.create('generic-role-task', { role: 'generic-role' });
      const result = await f.call(['task', 'claim', 'generic-role-task', '--request-id', 'claim-generic']);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(f.snapshot('generic-role-task').task.assignment.holder.sessionUuid, f.actor.id);
    });
  }
});

test('committed direct claim replays before a changed catalogue denies new admission', async t => {
  const f = fixture(t);
  await f.create('historical-claim', { role: 'configured-role' });
  await f.create('pending-removed-role', { role: 'configured-role' });
  const args = ['task', 'claim', 'historical-claim', '--revision', '1', '--request-id', 'claim-before-removal'];
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.taskReads, 1);
  const historical = f.receipt('claim-before-removal');
  const original = f.claimEvent('historical-claim', 'claim-before-removal');
  assert.equal(original.details.assignmentBefore, null);
  assert.equal(original.details.assignmentGenerationBefore, 0);
  f.configure([{ id: 'replacement-role' }]);
  assert.equal((await f.call(['task', 'comment', 'historical-claim',
    '--text', 'A later observation changes the current revision.', '--request-id', 'later-observation'])).ok, true);
  const current = f.snapshot('historical-claim');
  const replay = await f.call(args);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.taskReads, 0);
  assert.equal(replay.revision, first.revision);
  assert.equal(replay.result.assignmentId, first.result.assignmentId);
  assert.deepEqual(Object.fromEntries(Object.keys(historical.result).map(key => [key, replay[key]])),
    historical.result, 'Replay preserves every field of the original short claim receipt.');
  assert.deepEqual(f.receipt('claim-before-removal'), historical);
  assert.deepEqual(f.snapshot('historical-claim'), current);
  for (const [changedArgs, who] of [
    [args.map(value => value === '1' ? '99' : value), f.actor],
    [args, f.second],
    [[...args, '--prepare'], f.actor],
  ]) {
    const conflict = await f.call(changedArgs, who);
    assert.equal(conflict.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(conflict));
    assert.equal(conflict.taskReads, 0);
    assert.deepEqual(f.receipt('claim-before-removal'), historical);
    assert.deepEqual(f.snapshot('historical-claim'), current);
  }

  const pending = f.snapshot('pending-removed-role');
  const denied = await f.call(['task', 'claim', 'pending-removed-role', '--revision', '1', '--request-id', 'claim-after-removal'], f.second);
  assert.equal(denied.error?.code, 'ROLE_NOT_FOUND', JSON.stringify(denied));
  assert.equal(denied.taskReads, 1);
  assert.deepEqual(f.snapshot('pending-removed-role'), pending);
  assert.equal(f.receipt('claim-after-removal'), null);
});

test('configured role capacity permits distinct resources and still excludes a live competing resource', async t => {
  const f = fixture(t);
  await f.create('resource-one', { role: 'configured-role', resource: 'fixture-scene:one' });
  await f.create('resource-two', { role: 'configured-role', resource: 'fixture-scene:two' });
  await f.create('resource-conflict', { role: 'configured-role', resource: 'fixture-scene:one' });
  assert.equal((await f.call(['task', 'claim', 'resource-one', '--revision', '1', '--request-id', 'claim-resource-one'])).ok, true);
  assert.equal((await f.call(['task', 'claim', 'resource-two', '--revision', '1', '--request-id', 'claim-resource-two'], f.second)).ok, true);
  const first = f.snapshot('resource-one');
  const second = f.snapshot('resource-two');
  const pending = f.snapshot('resource-conflict');
  const denied = await f.call(['task', 'claim', 'resource-conflict', '--revision', '1', '--request-id', 'claim-conflicting-resource'], f.second);
  assert.equal(denied.error?.code, 'RESOURCE_BUSY', JSON.stringify(denied));
  assert.equal(denied.taskReads, 1);
  assert.deepEqual(f.snapshot('resource-conflict'), pending);
  assert.deepEqual(f.snapshot('resource-one'), first);
  assert.deepEqual(f.snapshot('resource-two'), second);
  assert.equal(f.receipt('claim-conflicting-resource'), null);
});

test('claim without a revision derives the latest task revision', async t => {
  const f = fixture(t);
  await f.create('derived-claim');
  assert.equal((await f.call(['task', 'comment', 'derived-claim', '--text', 'Advance this fixture.',
    '--request-id', 'advance-derived'])).ok, true);
  const before = f.snapshot('derived-claim').task;
  const result = await f.call(['task', 'claim', 'derived-claim', '--request-id', 'claim-derived']);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.taskReads, 1);
  assert.equal(f.claimEvent('derived-claim', 'claim-derived').beforeRevision, before.revision);
  assert.equal(result.revision, before.revision + 1);
});

test('explicit claim retains stale-revision and preparation admission guards', async t => {
  const f = fixture(t);
  await f.create('stale-claim');
  assert.equal((await f.call(['task', 'comment', 'stale-claim', '--text', 'A newer revision.',
    '--request-id', 'advance-stale'])).ok, true);
  const before = f.snapshot('stale-claim');
  const stale = await f.call(['task', 'claim', 'stale-claim', '--revision', '1',
    '--request-id', 'claim-stale']);
  assert.equal(stale.error?.code, 'REVISION_CONFLICT', JSON.stringify(stale));
  assert.equal(stale.taskReads, 1);
  assert.deepEqual(f.snapshot('stale-claim'), before);
  assert.equal(f.receipt('claim-stale'), null);

  await f.create('preparation-claim', { role: 'configured-role', resource: 'fixture-scene:prepare' });
  const unprepared = f.snapshot('preparation-claim');
  const denied = await f.call(['task', 'claim', 'preparation-claim', '--prepare', '--revision', '1',
    '--request-id', 'prepare-denied']);
  assert.equal(denied.error?.code, 'NOT_AUTHORIZED', JSON.stringify(denied));
  assert.equal(denied.taskReads, 1);
  assert.deepEqual(f.snapshot('preparation-claim'), unprepared);
  assert.equal(f.receipt('prepare-denied'), null);
});

test('explicit claim reports missing tasks and validates malformed fences before task lookup', async t => {
  const f = fixture(t);
  await f.create('untouched-task');
  const before = f.snapshot('untouched-task');
  // Malformed explicit fences refuse before opening storage. A valid fresh
  // request still needs the task to derive any omitted assignment or generation.
  for (const [requestId, flags, code, taskReads] of [
    ['missing-valid', ['--revision', '1'], 'TASK_NOT_FOUND', 1],
    ['missing-bad-revision', ['--revision', 'invalid'], 'ARGUMENT_INVALID', 0],
    ['missing-bad-assignment', ['--revision', '1', '--assignment', 'x'.repeat(201)], 'ARGUMENT_INVALID', 0],
    ['missing-bad-generation', ['--revision', '1', '--generation', 'invalid'], 'ARGUMENT_INVALID', 0],
  ]) {
    const result = await f.call(['task', 'claim', 'missing-task', ...flags, '--request-id', requestId]);
    assert.equal(result.exitCode, 1);
    assert.equal(result.error?.code, code, JSON.stringify(result));
    assert.equal(result.taskReads, taskReads);
    assert.equal(f.receipt(requestId), null);
  }
  assert.deepEqual(f.snapshot('untouched-task'), before);
});
