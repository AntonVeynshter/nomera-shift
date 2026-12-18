import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, loadProject } from '../src/profile-composition.mjs';
import { openStore, readRoleContext } from '../src/store.mjs';
import { snapshotSqliteAuthority } from './support/sqlite-readonly.mjs';

const NOW = 2_000_000_000_000;
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Held chief' };
const CHIEF = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };

test('CLI lists the final bounded page of a durable catalogue beyond the selected-role query limit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-discovery-1001-'));
  let store;
  t.after(() => {
    store?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  initializeProject(root, { id: 'role-discovery-fixture' });
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.roles = [CHIEF];
  fs.writeFileSync(file, JSON.stringify(raw));
  const profileBytes = fs.readFileSync(file, 'utf8');
  const profile = loadProject(root);
  store = openStore({ ...profile, initialize: true, now: () => NOW });
  const chief = store.createTask({ id: 'chief', role: CHIEF.id, title: 'Held chief',
    acceptance: 'Review fixture output.' }, { actor: ACTOR, requestId: randomUUID() });
  assert.equal(chief.target.kind, 'task');
  assert.equal(chief.target.id, 'chief');
  store.claimTask(chief.target.id, {}, { actor: ACTOR, requestId: randomUUID(),
    expectedRevision: chief.revision, assignmentId: null, assignmentGeneration: 0 });

  const roles = Array.from({ length: 1000 }, (_, index) => ({
    id: 'role-' + String(index).padStart(4, '0'), capacity: 1,
  }));
  const administrator = openStore({ ...profile, now: () => NOW,
    rolePolicyAuthority: { roleIds: [CHIEF.id] },
    authorize: ({ action }) => action === 'role_policy_update',
  });
  try {
    administrator.updateRolePolicy({ upsert: [CHIEF, ...roles.slice(0, 999)] },
      { actor: ACTOR, requestId: randomUUID(), expectedPolicyRevision: null });
    administrator.updateRolePolicy({ upsert: [roles[999]] },
      { actor: ACTOR, requestId: randomUUID(), expectedPolicyRevision: 1 });
  } finally { administrator.close(); }
  const policy = store.getRolePolicy();
  assert.equal(policy.header.roleCount, 1001);
  assert.equal(policy.roles.length, 1001);
  const before = snapshotSqliteAuthority(profile.dbPath, profile.projectId);

  const result = await runCLI(['role', 'list', '--project', root, '--offset', '1000', '--limit', '1'], {
    cwd: root, env: {},
    readRoleContext: (options, ids, filters) => readRoleContext({ ...options, now: () => NOW }, ids, filters),
  });
  const page = JSON.parse(result.output);
  assert.equal(page.ok, true, result.output);
  assert.equal(result.exitCode, 0);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  assert.equal(page.kind, 'role-list');
  assert.equal(page.configured, true);
  assert.equal(page.total, 1001);
  assert.equal(page.offset, 1000);
  assert.equal(page.shown, 1);
  assert.equal(page.nextOffset, null);
  assert.deepEqual(page.roles.map(role => role.id), ['role-0999']);
  assert.deepEqual(snapshotSqliteAuthority(profile.dbPath, profile.projectId), before);
  assert.equal(fs.readFileSync(file, 'utf8'), profileBytes);
});
