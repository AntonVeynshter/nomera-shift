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
import { snapshotSqliteAuthority } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Role history holder' };
const PEER = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Role history reader' };
const ROLES = [
  { id: 'one', criticality: 'critical', capacity: 2, description: 'First role', instructions: 'Keep its coverage.' },
  { id: 'two', criticality: 'normal', capacity: 2 },
];

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-role-history-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'cli-role-history' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    ...JSON.parse(fs.readFileSync(profileFile, 'utf8')), roles: ROLES,
  }));
  const store = openStore({ ...taskStoreOptions(profile), roles: ROLES, initialize: true });
  const tasks = new Map();
  const context = task => ({ actor: ACTOR, requestId: randomUUID(),
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  try {
    for (const [id, role, owned] of [['a-owned', 'one', true], ['b-candidate', 'one', false], ['c-candidate', 'two', false]]) {
      store.createTask({ id, role, title: id, acceptance: 'Keep the original complete task evidence.' }, context());
      let task = store.getTask(id);
      if (owned) {
        store.claimTask(id, {}, context(task));
        task = store.getTask(id);
      }
      for (let index = 0; index < 3; index++) {
        store.commentTask(id, { kind: 'note', text: id + '-' + index + ':' + 'history '.repeat(64) }, context(task));
        task = store.getTask(id);
      }
      tasks.set(id, task);
    }
  } finally { store.close(); }
  const authority = () => snapshotSqliteAuthority(profile.dbPath, profile.projectId);
  return { root, tasks, authority };
}

async function observeHistory(action) {
  const prepare = DatabaseSync.prototype.prepare;
  const observed = { commentQueries: 0, commentRows: 0, commentBytes: 0, runHistoryQueries: 0 };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    const comments = /\b(?:FROM|JOIN)\s+task_comments\b/i.test(sql);
    const history = /\b(?:FROM|JOIN)\s+task_run_history\b/i.test(sql);
    if (!comments && !history) return statement;
    return new Proxy(statement, {
      get(target, key) {
        const method = Reflect.get(target, key, target);
        if (key !== 'all' && key !== 'get') return typeof method === 'function' ? method.bind(target) : method;
        return (...parameters) => {
          const value = Reflect.apply(method, target, parameters);
          if (comments) observed.commentQueries++;
          if (history) observed.runHistoryQueries++;
          for (const row of key === 'all' ? value : [value]) {
            if (comments && row && typeof row.json === 'string') {
              observed.commentRows++;
              observed.commentBytes += Buffer.byteLength(row.json, 'utf8');
            }
          }
          return value;
        };
      },
    });
  };
  try { return { result: await action(), observed }; }
  finally { DatabaseSync.prototype.prepare = prepare; }
}

function completeResult(root, result) {
  assert.equal(result.exitCode, 0, result.output);
  const inline = JSON.parse(result.output);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  return inline.detail
    ? JSON.parse(fs.readFileSync(path.join(root, '.nomera-shift', 'details', inline.detail.slice(8) + '.json'), 'utf8'))
    : inline;
}

for (const action of ['list', 'show']) {
  for (const withActor of [false, true]) {
    test('CLI role ' + action + ' reads coverage without candidate or own history' + (withActor ? ' with actor' : ''), async t => {
      const f = fixture(t), before = f.authority();
      const args = ['role', action, ...(action === 'show' ? ['one'] : []), '--project', f.root,
        ...(withActor ? ['--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name] : [])];
      const { result, observed } = await observeHistory(() => runCLI(args, { cwd: f.root, env: {} }));
      const value = completeResult(f.root, result);
      assert.equal(value.kind, 'role-' + action);
      assert.equal(value.shown, action === 'show' ? 1 : 2);
      const one = value.roles.find(role => role.id === 'one');
      assert.deepEqual(one.ownTaskIds, withActor ? ['a-owned'] : []);
      assert.equal(one.availableSlots, 1);
      assert.equal(one.status, 'understaffed');
      assert.deepEqual(one.holders.map(holder => holder.taskIds), [['a-owned']]);
      assert.deepEqual(one.openTasks.map(task => task.id), ['a-owned', 'b-candidate']);
      assert.equal(one.openTasks[0].lastKnownAssignment.id, f.tasks.get('a-owned').assignment.id);
      assert.equal(one.openTasks[1].revision, f.tasks.get('b-candidate').revision);
      assert.equal(one.openTasksCoverage.status, 'complete');
      if (action === 'show') {
        assert.equal(one.description, ROLES[0].description);
        assert.equal(one.instructions, ROLES[0].instructions);
      } else {
        const two = value.roles.find(role => role.id === 'two');
        assert.equal(two.availableSlots, 2);
        assert.deepEqual(two.openTasks.map(task => task.id), ['c-candidate']);
        assert.match(value.snapshot, /^[0-9a-f]{64}$/);
      }
      assert.deepEqual(f.authority(), before);
      assert.deepEqual(observed, { commentQueries: 0, commentRows: 0, commentBytes: 0, runHistoryQueries: 0 });
    });
  }
}

test('CLI role next retains selection and complete chosen task evidence', async t => {
  const f = fixture(t), before = f.authority();
  const { result, observed } = await observeHistory(() => runCLI(
    ['role', 'next', '--project', f.root, '--agent-id', PEER.sessionUuid, '--agent', PEER.name],
    { cwd: f.root, env: {} }));
  const value = completeResult(f.root, result);
  assert.equal(value.kind, 'role-next');
  assert.equal(value.task.id, 'b-candidate');
  assert.deepEqual(value.task.comments, f.tasks.get('b-candidate').comments);
  assert.deepEqual(value.task.runHistory, f.tasks.get('b-candidate').runHistory);
  assert.ok(observed.commentRows >= 3);
  assert.ok(observed.commentBytes > 0);
  assert.deepEqual(f.authority(), before);
});
