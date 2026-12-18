import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t, { role = 'worker', resource = 'desktop' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-next-filters-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = initializeProject(root, { id: 'next-filter-project' });
  const actor = { sessionUuid: randomUUID(), name: 'Task filter fixture' };
  const options = { dbPath: profile.dbPath, projectId: profile.projectId };
  const store = openStore({ ...options, initialize: true });
  try {
    for (const input of [
      { id: 'other-task', role: 'different-role', resource: 'different-resource', priority: 0 },
      { id: 'matching-task', role, resource, priority: 2 },
    ]) {
      store.createTask({
        ...input, title: input.id,
        acceptance: { criterion: { type: 'manual', description: 'Inspect the result' } },
      }, { actor, requestId: randomUUID() });
    }
  } finally { store.close(); }
  let storeOpens = 0;
  return {
    get storeOpens() { return storeOpens; },
    async next(filters = [], { storeFailure } = {}) {
      const result = await runCLI(['task', 'next', '--project', root, ...filters], {
        cwd: root,
        env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name },
        openStore: opts => {
          storeOpens += 1;
          if (storeFailure) throw storeFailure;
          return openStore(opts);
        },
      });
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
      return { exitCode: result.exitCode, ...JSON.parse(result.output) };
    },
    snapshot() {
      const current = openStore(options);
      try {
        return {
          tasks: ['other-task', 'matching-task'].map(id => current.getTask(id)),
          events: current.events({ limit: 100 }).items,
        };
      } finally { current.close(); }
    },
  };
}

for (const [label, storeFailure] of [
  ['available task storage', undefined],
  ['unavailable task storage', new Error('Fixture task storage is unavailable.')],
]) {
  test('task next rejects an extra positional before opening ' + label, async t => {
    const f = fixture(t);
    const before = f.snapshot();
    const result = await f.next(['unexpected-id'], { storeFailure });
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'ARGUMENT_INVALID');
    assert.equal(result.error.message, 'task next does not accept a task ID.');
    assert.equal(f.storeOpens, 0, 'Invalid command syntax must not reach task storage.');
    assert.deepEqual(f.snapshot(), before, 'Invalid advice must leave tasks and history unchanged.');
  });
}

const invalidFilters = [
  ['empty', ''],
  ['blank', ' \t\n '],
  ['201 UTF-16 units', 'r'.repeat(201)],
  ['multibyte 201 UTF-16 units', '😀'.repeat(100) + 'x'],
];

for (const field of ['role', 'resource']) {
  for (const [label, value] of invalidFilters) {
    test('task next rejects ' + label + ' --' + field + ' before opening task storage', async t => {
      const f = fixture(t);
      const before = f.snapshot();
      const result = await f.next(['--' + field + '=' + value]);
      assert.equal(result.exitCode, 1, JSON.stringify(result));
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'ARGUMENT_INVALID');
      assert.equal(f.storeOpens, 0, 'Invalid filters must not reach task storage.');
      assert.deepEqual(f.snapshot(), before, 'Rejected advice must leave tasks and history unchanged.');
    });
  }
}

test('task next keeps omitted and valid filters advisory on real SQLite tasks', async t => {
  const f = fixture(t);
  const before = f.snapshot();
  const omitted = await f.next();
  assert.equal(omitted.exitCode, 0);
  assert.equal(omitted.task.id, 'other-task');
  for (const filters of [
    ['--role', 'worker'], ['--resource', 'desktop'],
    ['--role', 'worker', '--resource', 'desktop'],
  ]) {
    const matched = await f.next(filters);
    assert.equal(matched.exitCode, 0, JSON.stringify(matched));
    assert.equal(matched.task.id, 'matching-task');
    assert.equal(matched.task.assignment, null);
  }
  const absent = await f.next(['--role', 'unknown-role']);
  assert.equal(absent.exitCode, 0);
  assert.equal(absent.task, null);
  assert.deepEqual(f.snapshot(), before, 'Recommendations must not claim or modify a task.');
});

test('task next accepts a padded role query without normalizing it', async t => {
  const f = fixture(t, { role: 'Role-Ø😀' });
  const before = f.snapshot();
  const padded = await f.next(['--role', '  Role-Ø😀  ']);
  assert.equal(padded.exitCode, 0, JSON.stringify(padded));
  assert.equal(padded.ok, true);
  assert.equal(padded.task, null, 'A raw padded query must not match an unpadded role.');
  const exact = await f.next(['--role', 'Role-Ø😀']);
  assert.equal(exact.exitCode, 0, JSON.stringify(exact));
  assert.equal(exact.task.id, 'matching-task');
  assert.equal(exact.task.role, 'Role-Ø😀');
  assert.equal(exact.task.assignment, null);
  assert.deepEqual(f.snapshot(), before, 'Both forms of advice must leave tasks and history unchanged.');
});

for (const [label, role, resource] of [
  ['Unicode role and portable resource', 'Role-Ø😀', 'Resource-01'],
  ['200-unit role and 128-character resource', '😀'.repeat(100), 'r'.repeat(128)],
]) {
  test('task next preserves exact ' + label + ' filter values', async t => {
    const f = fixture(t, { role, resource });
    const before = f.snapshot();
    const result = await f.next(['--role', role, '--resource', resource]);
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.task.id, 'matching-task');
    assert.equal(result.task.role, role);
    assert.equal(result.task.resource, resource);
    assert.equal(result.task.assignment, null);
    assert.deepEqual(f.snapshot(), before);
  });
}

for (const [label, resource] of [
  ['padded portable resource', '  desktop  '],
  ['200-character resource', 'r'.repeat(200)],
  ['200-unit Unicode resource', '😀'.repeat(100)],
]) {
  test('task next preserves a raw ' + label + ' query without creating an invalid stored resource', async t => {
    const f = fixture(t), before = f.snapshot();
    const unmatched = await f.next(['--resource', resource]);
    assert.equal(unmatched.exitCode, 0, JSON.stringify(unmatched));
    assert.equal(unmatched.ok, true);
    assert.equal(unmatched.task, null, 'A raw query must not be normalized to a stored resource.');
    const exact = await f.next(['--resource', 'desktop']);
    assert.equal(exact.exitCode, 0, JSON.stringify(exact));
    assert.equal(exact.task.id, 'matching-task');
    assert.equal(exact.task.resource, 'desktop');
    assert.equal(exact.task.assignment, null);
    assert.deepEqual(f.snapshot(), before);
  });
}
