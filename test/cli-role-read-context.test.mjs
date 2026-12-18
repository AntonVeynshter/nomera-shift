import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, readRoleContext } from '../src/store.mjs';
import { snapshotSqliteAuthority, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Role context fixture holder' };
const ROLE = { id: 'budget-role', criticality: 'critical', capacity: 1,
  description: 'Read the original role observation.', instructions: 'Keep its caller budget.' };

function budget() {
  let remaining = 60000;
  const operationContext = { remainingMs() {
    assert.equal(this, operationContext);
    return remaining;
  } };
  return { operationContext, expire() { remaining = 0; }, expired: () => remaining === 0 };
}

function fixture(t, { large = true } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-role-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'cli-role-context' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    ...JSON.parse(fs.readFileSync(profileFile, 'utf8')), roles: [ROLE],
  }));
  const seed = openStore({ ...taskStoreOptions(profile), roles: [ROLE], initialize: true });
  let task;
  try {
    const created = seed.createTask({ id: 'role-context-task', role: ROLE.id,
      title: large ? 'The full role task description. '.repeat(100) : 'Read the role task.',
      nextAction: 'Inspect the existing task without changing its assignment.',
      acceptance: 'The role reader keeps the original caller budget.' },
    { actor: ACTOR, requestId: randomUUID() });
    assert.deepEqual(created.target, { kind: 'task', id: 'role-context-task' });
    task = seed.getTask(created.target.id);
    assert.equal(task.revision, created.revision);
    const claimed = seed.claimTask(task.id, {}, { actor: ACTOR, requestId: randomUUID(),
      expectedRevision: task.revision, assignmentId: null,
      assignmentGeneration: task.assignmentGeneration });
    assert.deepEqual(claimed.target, { kind: 'task', id: task.id });
    task = seed.getTask(claimed.target.id);
    assert.equal(task.revision, claimed.revision);
  } finally { seed.close(); }
  const authority = () => snapshotSqliteAuthority(profile.dbPath, profile.projectId);
  const call = async (action, control, { target = root, expireAfterRead = false, projectRole = x => x } = {}) => {
    let reads = 0, storeContext;
    const result = await withSqliteReadOnlySQL(() => runCLI(
      ['role', action, ...(action === 'show' ? [ROLE.id] : []), '--project', target,
        '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name], {
        cwd: root, env: {}, operationContext: control.operationContext,
        openStore() { assert.fail('Role readers must not open a mutable Store.'); },
        readRoleContext(options, ids, filters) {
          reads++;
          storeContext = options.operationContext;
          const observed = readRoleContext(options, ids, filters);
          if (expireAfterRead) control.expire();
          return projectRole(observed);
        },
      }), { detailMetadataPath: path.join(root, '.nomera-shift', 'details-retention.sqlite') });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, value: JSON.parse(result.output), reads, storeContext };
  };
  return { root, task, authority, call };
}

// Observe real I/O after caller expiry, without replacing filesystem results.
function observeExpiredIO(t, root, control) {
  const calls = [], restores = [];
  let active = true;
  const install = (object, key) => {
    const original = object[key];
    const observed = t.mock.method(object, key, (...args) => {
      const file = typeof args[0] === 'string' ? path.resolve(args[0]) : null;
      if (control.expired() && (file === root || file?.startsWith(root + path.sep)))
        calls.push({ method: key, file });
      return Reflect.apply(original, object, args);
    });
    restores.push(() => observed.mock.restore());
  };
  for (const key of ['existsSync', 'accessSync', 'openSync', 'readFileSync', 'writeFileSync',
    'statSync', 'lstatSync', 'mkdirSync', 'renameSync', 'linkSync']) install(fs, key);
  install(fs.realpathSync, 'native');
  syncBuiltinESMExports();
  const stop = () => {
    if (!active) return;
    active = false;
    for (const restore of restores.reverse()) restore();
    syncBuiltinESMExports();
  };
  t.after(stop);
  return { calls, stop };
}

for (const action of ['list', 'show']) {
  for (const large of [false, true]) {
    test('CLI role ' + action + ' keeps the caller context and complete ' +
      (large ? 'compact' : 'small') + ' observation without authority writes', async t => {
      const f = fixture(t, { large }), before = f.authority(), control = budget();
      const result = await f.call(action, control);
      assert.equal(result.exitCode, 0, JSON.stringify(result.value));
      assert.equal(result.value.ok, true);
      assert.equal(result.storeContext, control.operationContext);
      assert.equal(result.reads, 1);
      assert.equal(result.value.kind, 'role-' + action);
      assert.equal(result.value.shown, 1);
      assert.equal(result.value.nextOffset, null);
      let row = result.value.roles[0];
      if (large) {
        assert.equal(result.value.fieldsOmitted, true);
        assert.match(result.value.detail, /^details:[0-9a-f-]{36}$/);
        const full = JSON.parse(fs.readFileSync(path.join(f.root, '.nomera-shift', 'details',
          result.value.detail.slice(8) + '.json'), 'utf8'));
        row = full.roles[0];
      } else {
        assert.equal(result.value.detail, undefined);
      }
      assert.equal(row.id, ROLE.id);
      assert.equal(row.status, 'covered');
      assert.equal(row.holders[0].sessionUuid, ACTOR.sessionUuid);
      assert.deepEqual(row.holders[0].taskIds, [f.task.id]);
      assert.equal(row.openTasks[0].title, f.task.title);
      assert.equal(row.openTasks[0].lastKnownAssignment.id, f.task.assignment.id);
      if (action === 'show') {
        assert.equal(row.description, ROLE.description);
        assert.equal(row.instructions, ROLE.instructions);
      }
      assert.deepEqual(f.authority(), before);
    });
  }

  test('CLI role ' + action + ' preserves observed renewal numbers on per-task leases only', async t => {
    const f = fixture(t, { large: false }), before = f.authority();
    const observations = [];
    for (const [renewalNumber, expired] of [[0, false], [73, true], [Number.MAX_SAFE_INTEGER, false], [undefined, false]]) {
      const result = await f.call(action, budget(), { projectRole: observed => {
        const [task] = observed.tasks;
        const assignment = { ...task.assignment, progress: 'private', evidence: 'not a public field' };
        if (renewalNumber === undefined) delete assignment.renewalNumber;
        else assignment.renewalNumber = renewalNumber;
        if (expired) assignment.expiresAt = observed.observedAt;
        const title = expired ? 'Long role detail. '.repeat(200) : 'Read.';
        return { ...observed, tasks: [{ ...task, assignment, title }] };
      } });
      assert.equal(result.exitCode, 0, JSON.stringify(result.value));
      assert.equal(result.reads, 1);
      const page = result.value.detail ? JSON.parse(fs.readFileSync(path.join(f.root, '.nomera-shift', 'details',
        result.value.detail.slice(8) + '.json'), 'utf8')) : result.value;
      if (expired) assert.equal(result.value.fieldsOmitted, true);
      const [row] = page.roles;
      const [{ assignmentState, lastKnownAssignment: lease }] = row.openTasks;
      assert.equal(assignmentState, expired ? 'expired' : 'live');
      assert.equal(lease.id, f.task.assignment.id);
      assert.equal(lease.generation, f.task.assignment.generation);
      assert.equal('progress' in lease || 'evidence' in lease, false);
      assert.ok(row.holders.every(holder => !('renewalNumber' in holder)));
      observations.push(Object.hasOwn(lease, 'renewalNumber') ? lease.renewalNumber : 'absent');
    }
    assert.deepEqual(f.authority(), before);
    assert.deepEqual(observations, [0, 73, Number.MAX_SAFE_INTEGER, 'absent']);
  });

  for (const project of ['existing', 'missing']) {
    test('CLI role ' + action + ' refuses an expired caller before ' + project + ' project I/O', async t => {
      const f = fixture(t), before = f.authority(), control = budget();
      control.expire();
      const io = observeExpiredIO(t, f.root, control);
      let result;
      try {
        result = await f.call(action, control,
          { target: project === 'existing' ? f.root : path.join(f.root, 'missing-project') });
      } finally { io.stop(); }
      assert.equal(result.exitCode, 1, JSON.stringify(result.value));
      assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
      assert.equal(result.reads, 0);
      assert.deepEqual(io.calls, [], 'Expired callers do not inspect the selected project.');
      assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
      assert.deepEqual(f.authority(), before);
    });
  }

  test('CLI role ' + action + ' starts no detail I/O after its real SQLite observation exhausts the caller', async t => {
    const f = fixture(t), before = f.authority(), control = budget();
    const io = observeExpiredIO(t, f.root, control);
    let result;
    try {
      result = await f.call(action, control, { expireAfterRead: true });
    } finally { io.stop(); }
    assert.equal(result.exitCode, 1, JSON.stringify(result.value));
    assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
    assert.equal(result.storeContext, control.operationContext);
    assert.equal(result.reads, 1);
    assert.deepEqual(io.calls, [], 'No new filesystem phase starts after the observed snapshot.');
    assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
    assert.deepEqual(f.authority(), before);
  });
}
