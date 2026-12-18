import test from 'node:test';
import assert from 'node:assert/strict';
import { retireLegacyRolePolicy } from './support/legacy-role-policy-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, readRoleContext } from '../src/store.mjs';
import { snapshotSqliteAuthority, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const NOW = 2_000_000_000_000;
const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Role close fixture' };
const ROLE = { id: 'coverage-role', capacity: 1, criticality: 'critical',
  description: 'Read existing coverage.', instructions: 'Keep the original observation.' };
const CHIEF = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
const DURABLE = { id: 'stored-only-role', capacity: 2, criticality: 'high',
  description: 'Stored role description.', instructions: 'Use the effective stored catalogue.' };

function fixture(t, roles = [ROLE], { claimFirst = false, longTasks = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-close-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'cli-role-close-fixture' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configure = values => fs.writeFileSync(profileFile, JSON.stringify({
    ...JSON.parse(fs.readFileSync(profileFile, 'utf8')), roles: values,
  }) + '\n');
  configure(roles);
  const options = { ...taskStoreOptions(profile), now: () => NOW, leaseMs: 60_000,
    rolePolicies: Object.fromEntries(roles.map(role => [role.id, { capacity: role.capacity }])) };
  const context = task => ({ actor: ACTOR, requestId: randomUUID(),
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  const create = (store, id, role) => {
    const receipt = store.createTask({ id, role, title: 'Read ' + id,
      nextAction: longTasks ? 'Inspect the retained task context. '.repeat(70) : 'Inspect this task.',
      acceptance: 'Keep the completed role observation.' }, context());
    return store.getTask(receipt.target.id);
  };
  const seed = openStore({ ...options, initialize: true });
  const tasks = [];
  try {
    for (let index = 0; index < roles.length; index++) {
      let task = create(seed, 'coverage-task-' + index, roles[index].id);
      if ((claimFirst && index === 0) || roles[index].id === CHIEF.id) {
        const claimed = seed.claimTask(task.id, {}, context(task));
        task = seed.getTask(claimed.target.id);
      }
      tasks.push(task);
    }
  } finally { seed.close(); }
  const details = path.join(root, '.nomera-shift', 'details');
  const published = () => fs.existsSync(details)
    ? fs.readdirSync(details).filter(name => name.endsWith('.json')).sort() : [];
  const snapshot = () => ({
    authority: snapshotSqliteAuthority(profile.dbPath, profile.projectId),
    profile: fs.readFileSync(profileFile, 'utf8'),
  });
  return {
    root, profile, tasks, configure, published, snapshot,
    unchanged(before) { assert.deepEqual(snapshot(), before); },
    page(value) {
      if (!value.detail) return value;
      assert.match(value.detail, /^details:[0-9a-f-]{36}$/);
      return JSON.parse(fs.readFileSync(path.join(details, value.detail.slice(8) + '.json'), 'utf8'));
    },
    update(delta, { legacy = false } = {}) {
      const administrator = openStore({ ...options, rolePolicyAuthority: { roleIds: [CHIEF.id] },
        authorize: ({ action }) => action === 'role_policy_update' });
      try {
        const expectedPolicyRevision = administrator.getRolePolicy().header?.revision ?? null;
        const updateContext = { ...context(), expectedPolicyRevision };
        if (legacy) retireLegacyRolePolicy(administrator, options, delta, updateContext);
        else administrator.updateRolePolicy(delta, updateContext);
        return administrator.getRolePolicy();
      } finally { administrator.close(); }
    },
    add(id, role) {
      const store = openStore(options);
      try { return create(store, id, role); }
      finally { store.close(); }
    },
  };
}

async function call(f, args, { failClose = true, corruptResult, invalidSelection = false } = {}) {
  const seen = { reads: 0, closes: 0 }, beforeDetails = f.published();
  const result = await withSqliteReadOnlySQL(() => runCLI(
    ['role', ...args, '--project', f.root, '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name], {
      cwd: f.root, env: {},
      openStore() { assert.fail('Role list/show must not open a mutable Store.'); },
      readTaskInventory() { assert.fail('Role coverage must not read task inventory.'); },
      readRoleContext(options, ids, filters) {
        seen.reads++;
        // Limit the injected fault to the actual observation helper. Its original
        // close completes before throwing; later detail retention uses normal I/O.
        const actualClose = DatabaseSync.prototype.close;
        DatabaseSync.prototype.close = function (...operands) {
          const value = Reflect.apply(actualClose, this, operands);
          seen.closes++;
          if (failClose) throw Object.assign(new Error('Injected after actual role SQLite close.'), { code: 'EIO' });
          return value;
        };
        try {
          const value = readRoleContext({ ...options, now: () => NOW },
            invalidSelection ? [''] : ids, filters);
          seen.known = structuredClone(value);
          return value;
        } catch (error) {
          seen.primaryCode = error.code;
          seen.hasResult = Object.hasOwn(error, 'result');
          if (seen.hasResult) {
            seen.known = structuredClone(error.result);
            if (corruptResult) error.result = corruptResult(structuredClone(error.result));
          }
          throw error;
        } finally { DatabaseSync.prototype.close = actualClose; }
      },
    }), { detailMetadataPath: path.join(f.root, '.nomera-shift', 'details-retention.sqlite') });
  assert.deepEqual([seen.reads, seen.closes], [1, invalidSelection ? 0 : 1],
    'Invalid role selectors are rejected before opening SQLite; a completed observation closes once.');
  assert.ok(result.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
  const addedDetails = f.published().filter(name => !beforeDetails.includes(name));
  assert.ok(addedDetails.length <= 1, 'A role response publishes at most its existing single detail.');
  return { ...result, value: JSON.parse(result.output), seen, addedDetails };
}

function failedClose(result, kind) {
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.ok, false);
  assert.equal(result.value.error?.code, 'STORE_CLOSE_FAILED', result.output);
  assert.equal(result.value.cleanupFailed, true);
  assert.equal(result.value.kind, kind);
  assert.equal(result.seen.hasResult, true);
  assert.notEqual(result.value.committed, true);
  assert.equal(Object.hasOwn(result.value, 'receiptRef'), false);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 1900,
    'The existing role-page budget includes the actual cleanup diagnostic.');
}

for (const action of ['list', 'show']) {
  test('real role ' + action + ' keeps completed coverage after its single helper close fails', async t => {
    const f = fixture(t, [ROLE], { claimFirst: true }), before = f.snapshot();
    const args = [action, ...(action === 'show' ? [ROLE.id] : [])];
    const normal = await call(f, args, { failClose: false });
    const recovered = await call(f, args);
    assert.equal(normal.exitCode, 0);
    failedClose(recovered, 'role-' + action);
    const full = f.page(recovered.value), expected = f.page(normal.value);
    const { cleanupFailed, error, ...withoutCleanup } = full;
    assert.deepEqual({ ...withoutCleanup, ok: true }, expected);
    assert.equal(cleanupFailed, true);
    assert.equal(error.code, 'STORE_CLOSE_FAILED');
    assert.equal(full.observedAt, recovered.seen.known.observedAt);
    assert.equal(full.roles[0].id, ROLE.id);
    assert.equal(full.roles[0].status, 'covered');
    assert.deepEqual(full.roles[0].holders[0].taskIds, [f.tasks[0].id]);
    assert.equal(full.roles[0].holders[0].sessionUuid, ACTOR.sessionUuid);
    assert.equal(full.roles[0].openTasks[0].lastKnownAssignment.id, f.tasks[0].assignment.id);
    if (action === 'show') {
      assert.equal(full.roles[0].description, ROLE.description);
      assert.equal(full.roles[0].instructions, ROLE.instructions);
    }
    f.unchanged(before);
  });
}

test('close recovery uses the effective stored catalogue with an empty profile registry', async t => {
  const f = fixture(t, [CHIEF]);
  const policy = f.update({ upsert: [CHIEF, DURABLE] });
  f.add('stored-role-task', DURABLE.id);
  f.configure([]);
  const before = f.snapshot();
  for (const args of [['list'], ['show', DURABLE.id]]) {
    const result = await call(f, args);
    failedClose(result, 'role-' + args[0]);
    const full = f.page(result.value);
    assert.equal(full.policyRevision, policy.header.revision);
    const row = full.roles.find(item => item.id === DURABLE.id);
    assert.ok(row, 'The durable-only role remains in the observed catalogue.');
    assert.equal(row.capacity, 2);
    assert.equal(row.openTasks[0].id, 'stored-role-task');
    if (args[0] === 'show') assert.equal(row.instructions, DURABLE.instructions);
  }
  f.unchanged(before);
});

test('a historical empty stored catalogue keeps its revision and zero coverage after close fails', async t => {
  const f = fixture(t, [CHIEF, ROLE]);
  f.update({ upsert: [CHIEF, ROLE] });
  const policy = f.update({ remove: [CHIEF.id, ROLE.id] }, { legacy: true });
  const before = f.snapshot();
  const listed = await call(f, ['list']);
  failedClose(listed, 'role-list');
  assert.equal(listed.value.configured, false);
  assert.equal(listed.value.policyRevision, policy.header.revision);
  assert.deepEqual(listed.value.roles, []);
  assert.equal(listed.value.task, null);
  assert.equal(listed.value.shown, 0);
  assert.equal(listed.value.nextOffset, null);
  assert.equal(listed.addedDetails.length, 0);
  const shown = await call(f, ['show', ROLE.id]);
  assert.equal(shown.exitCode, 1);
  assert.equal(shown.value.error.code, 'ROLE_NOT_CONFIGURED');
  assert.equal(shown.value.error.details.policyRevision, policy.header.revision);
  assert.equal(Object.hasOwn(shown.value, 'cleanupFailed'), false);
  f.unchanged(before);
});

test('escaped Unicode coverage pages keep exact IDs, snapshots, cursors and one complete detail', async t => {
  const roles = Array.from({ length: 14 }, (_, index) => ({
    id: 'role-' + String(index).padStart(2, '0') + '-😀' + '"\\'.repeat(50),
    capacity: 1, criticality: 'critical',
  }));
  const f = fixture(t, roles, { longTasks: true }), before = f.snapshot(), seen = [];
  let offset = 0, snapshot, pages = 0;
  do {
    assert.ok(pages++ < roles.length);
    const result = await call(f, ['list', '--limit', '100', '--offset', String(offset),
      ...(snapshot ? ['--snapshot', snapshot] : [])]);
    failedClose(result, 'role-list');
    const value = result.value, full = f.page(value);
    assert.equal(result.addedDetails.length, 1);
    assert.equal(value.fieldsOmitted, true);
    assert.equal(value.total, roles.length);
    assert.equal(value.offset, offset);
    assert.ok(value.shown > 0);
    assert.equal(value.shown, value.roles.length);
    assert.equal(value.omitted, roles.length - value.shown);
    assert.equal(value.omittedBefore, offset);
    assert.equal(value.omittedAfter, roles.length - offset - value.shown);
    assert.equal(value.nextOffset, offset + value.shown < roles.length ? offset + value.shown : null);
    snapshot ??= value.snapshot;
    assert.equal(value.snapshot, snapshot);
    for (const key of ['kind', 'observedAt', 'policyRevision', 'snapshot', 'snapshotScope',
      'total', 'offset', 'shown', 'omitted', 'omittedBefore', 'omittedAfter', 'nextOffset',
      'ok', 'cleanupFailed', 'error']) assert.deepEqual(full[key], value[key], key);
    assert.deepEqual(full.roles.map(row => row.id), value.roles.map(row => row.id));
    for (let index = 0; index < value.roles.length; index++) {
      const row = value.roles[index];
      assert.equal(row.detailRef, value.detail);
      assert.equal(row.jsonPointer, '/roles/' + index);
      assert.equal(full.roles[index].openTasks[0].declaredNextAction,
        f.tasks[offset + index].nextAction);
    }
    seen.push(...value.roles.map(row => row.id));
    offset = value.nextOffset;
  } while (offset !== null);
  assert.deepEqual(seen, roles.map(role => role.id));
  assert.equal(new Set(seen).size, roles.length);
  assert.equal(f.published().length, pages);
  f.unchanged(before);
});

test('validation before observation and later role/snapshot refusals remain primary', async t => {
  const f = fixture(t), before = f.snapshot();
  const invalid = await call(f, ['list'], { invalidSelection: true });
  assert.equal(invalid.exitCode, 1);
  assert.equal(invalid.value.error.code, 'INVALID_INPUT');
  assert.equal(invalid.seen.hasResult, false);
  for (const [args, expected] of [
    [['show', 'missing-role'], 'ROLE_NOT_FOUND'],
    [['list', '--snapshot', '0'.repeat(64)], 'ROLES_SNAPSHOT_MISMATCH'],
  ]) {
    const result = await call(f, args);
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error.code, expected);
    assert.equal(Object.hasOwn(result.value, 'roles'), false);
    assert.equal(Object.hasOwn(result.value, 'cleanupFailed'), false);
  }
  f.unchanged(before);
});

test('incompatible attached role contexts remain ordinary failures', async t => {
  const f = fixture(t), before = f.snapshot();
  const corruptions = [
    value => ({ ...value, tasks: null }),
    value => ({ ...value, candidates: null }),
    value => ({ ...value, observedAt: 'not-a-date' }),
    value => ({ ...value, rolePolicy: null }),
    value => ({ ...value, rolePolicy: { ...value.rolePolicy, header: { revision: 'wrong' } } }),
    value => ({ ...value, tasks: value.tasks.map(task => ({ ...task, projectId: 'another-project' })) }),
  ];
  for (const corruptResult of corruptions) {
    const result = await call(f, ['list'], { corruptResult });
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error.code, 'INTERNAL_ERROR');
    assert.equal(Object.hasOwn(result.value, 'roles'), false);
    assert.equal(Object.hasOwn(result.value, 'cleanupFailed'), false);
    assert.equal(result.addedDetails.length, 0);
  }
  f.unchanged(before);
});

for (const action of ['list', 'show']) {
  test('maximally escaped role ' + action + ' publishes one complete page after close failure', async t => {
    const role = { ...ROLE, id: 'R' + '\u0001'.repeat(199) };
    assert.equal(role.id.length, 200);
    const f = fixture(t, [role], { longTasks: true }), before = f.snapshot();
    const args = [action, ...(action === 'show' ? [role.id] : [])];
    const normal = await call(f, args, { failClose: false });
    assert.equal(normal.exitCode, 0);
    assert.equal(normal.addedDetails.length, 1);
    const recovered = await call(f, args);
    assert.equal(recovered.exitCode, 1);
    assert.equal(recovered.value.ok, false);
    assert.equal(recovered.value.error.code, 'STORE_CLOSE_FAILED');
    assert.equal(recovered.value.cleanupFailed, true);
    assert.equal(recovered.value.kind, 'role-' + action);
    assert.equal(recovered.addedDetails.length, 1);
    assert.equal(recovered.value.roles[0].id, role.id);
    assert.equal(recovered.value.roles[0].detailRef, recovered.value.detail);
    assert.equal(recovered.value.roles[0].jsonPointer, '/roles/0');
    const full = f.page(recovered.value);
    assert.equal(full.roles[0].id, role.id);
    assert.equal(full.roles[0].openTasks[0].declaredNextAction, f.tasks[0].nextAction);
    for (const key of ['kind', 'observedAt', 'policyRevision', 'snapshot', 'total',
      'offset', 'shown', 'omitted', 'omittedBefore', 'omittedAfter', 'nextOffset',
      'ok', 'cleanupFailed', 'error']) assert.deepEqual(full[key], recovered.value[key], key);
    const { cleanupFailed, error, ...withoutCleanup } = full;
    assert.deepEqual({ ...withoutCleanup, ok: true }, f.page(normal.value));
    assert.equal(cleanupFailed, true);
    assert.equal(error.code, 'STORE_CLOSE_FAILED');
    assert.equal(f.published().length, 2);
    f.unchanged(before);
  });
}
