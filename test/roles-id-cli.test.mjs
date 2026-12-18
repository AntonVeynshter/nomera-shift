import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { validateRoleRegistry } from '../src/roles.mjs';
import { beadsOptions } from './support/beads.mjs';

const ACTOR = { id: '84f842cb-2671-4dcb-aec2-4c48da5ba672', name: 'Role identifier fixture' };
const OBSERVED_AT = '2033-05-18T03:33:20.000Z';

function fixture(t, roleId) {
  assert.equal(validateRoleRegistry([{ id: roleId }])[0].id, roleId);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-id-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root, { id: 'role-id-cli-fixture', ...beadsOptions() });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  fs.writeFileSync(profileFile, JSON.stringify({ ...profile, roles: [{ id: roleId, capacity: 1 }] }));
  const task = {
    id: 'role-id-fixture-task', projectId: profile.projectId, revision: 1,
    title: 'Read this fixture task', role: roleId, resource: null, state: 'open', priority: 2,
    assignment: null, assignmentGeneration: 0, blocker: null, run: null,
    dependencies: [], comments: [], createdAt: OBSERVED_AT, updatedAt: OBSERVED_AT,
    acceptance: { criterion: { type: 'manual', description: 'Inspect the fixture result' } },
  };
  let reads = 0;
  const call = async (args, extra = {}) => {
    const result = await runCLI(args, {
      cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR.id, NOMERA_SHIFT_AGENT: ACTOR.name },
      openStore: () => { throw new Error('Role identifier reads must not open a mutable store.'); },
      readRoleContext: (_options, candidateRoleIds) => {
        reads += 1;
        const selecting = args[1] === 'next';
        assert.deepEqual(candidateRoleIds, selecting ? [roleId] : []);
        return { tasks: [task], candidates: selecting ? [{ roleId, task }] : [], observedAt: OBSERVED_AT };
      },
      ...extra,
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  return { call, get reads() { return reads; } };
}

const validRoleIds = [
  ['Unicode', 'Shift-review-🛠️'],
  ['exact 200-character maximum', 'r'.repeat(200)],
];

for (const [label, roleId] of validRoleIds) {
  test(`role show accepts a registry-valid ${label} role ID`, async t => {
    const f = fixture(t, roleId);
    const result = await f.call(['role', 'show', roleId]);
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'role-show');
    assert.equal(result.roles[0].id, roleId);
    assert.equal(f.reads, 1);
  });

  test(`role next --role accepts a registry-valid ${label} role ID`, async t => {
    const f = fixture(t, roleId);
    const result = await f.call(['role', 'next', '--role', roleId]);
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'role-next');
    assert.equal(result.task.id, 'role-id-fixture-task');
    assert.equal(result.task.role, roleId);
    assert.equal(f.reads, 1);
  });
}

test('task IDs outside the M02 bounds are rejected before task reads', async t => {
  const f = fixture(t, 'normal');
  let taskReads = 0;
  // M02 admits nonblank IDs through 200 UTF-16 units. Valid Unicode and
  // 129-unit IDs are exercised against the real Store in cli-task-ids.test.mjs.
  for (const id of ['', ' \t ', 't'.repeat(201), '🟢'.repeat(100) + 't']) {
    const result = await f.call(['task', 'show', id], {
      openStore: () => ({
        getTask() { taskReads += 1; throw new Error('Invalid task ID reached the store.'); },
        close() {},
      }),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.error.code, 'ARGUMENT_INVALID', JSON.stringify(result));
  }
  assert.equal(taskReads, 0);
});

test('role reads still require a valid session UUID when identity is supplied', async t => {
  const f = fixture(t, 'normal');
  const result = await f.call(['role', 'next', '--role', 'normal', '--agent-id', 'not-a-session-uuid']);
  assert.equal(result.exitCode, 1);
  assert.equal(result.error.code, 'AGENT_ID_REQUIRED', JSON.stringify(result));
  assert.equal(f.reads, 0);
});
