import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { snapshotSqliteAuthority } from './support/sqlite-readonly.mjs';
import { retireLegacyRolePolicy } from './support/legacy-role-policy-fixture.mjs';

const A = { sessionUuid: 'adfa0001-1111-4111-8111-111111111111', name: 'Role registry caller' };
const CHIEF = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
const WORK = { id: 'work', capacity: 1, criticality: 'normal' };
const context = task => ({ actor: A, requestId: randomUUID(), ...(task ? {
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration,
} : {}) });
const createInput = fields => ({ requestId: randomUUID(), id: 'role-' + randomUUID(),
  title: 'Create work with an existing role', acceptance: 'Use the effective role registry.', ...fields });
const editInput = (task, changes) => ({ taskId: task.id, requestId: randomUUID(),
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration, changes });

async function fixture(t, transport, roles) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-registry-callers-')));
  const profile = initializeProject(root, { id: 'role-registry-callers' });
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const configured = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (roles === undefined) delete configured.roles;
  else configured.roles = roles;
  fs.writeFileSync(file, JSON.stringify(configured) + '\n');
  const settings = taskStoreOptions(profile), cleanup = [];
  const store = openStore({ ...settings, initialize: true, authorize: () => true,
    rolePolicies: Object.fromEntries((roles ?? []).map(role => [role.id, role])),
    rolePolicyAuthority: { roleIds: [CHIEF.id] } });
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally { try { store.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } }
  });
  let call;
  if (transport === 'CLI') {
    call = async (operation, input) => {
      const args = ['task', operation, ...(operation === 'create' ? [] : [input.taskId]),
        '--project', root, '--agent-id', A.sessionUuid, '--agent', A.name];
      const names = { requestId: 'request-id', expectedRevision: 'revision', assignmentGeneration: 'generation' };
      for (const [key, value] of Object.entries(input)) {
        if (key === 'taskId') continue;
        if (key === 'role' && value === null) continue;
        if (key === 'assignmentId') args.push(...(value === null ? ['--unassigned'] : ['--assignment', value]));
        else args.push('--' + (names[key] ?? key), key === 'changes' ? JSON.stringify(value) : String(value));
      }
      const result = await runCLI(args, { cwd: root, env: {} });
      return JSON.parse(result.output);
    };
  } else {
    const server = createCallerBoundServer({ projectPath: root, actor: A, env: {} });
    const [wire, serverWire] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'role-registry-test', version: '1' }, { capabilities: {} });
    const serving = await serveStdio(() => server, { transport: serverWire });
    cleanup.push(async () => {
      try { await client.close(); }
      finally { try { await serving.close(); } finally { await wire.close(); await serverWire.close(); } }
    });
    await client.connect(wire);
    call = async (operation, input) => {
      const result = await client.callTool({ name: 'shift_tasks_' + operation, arguments: input });
      return JSON.parse(result.content[0].text);
    };
  }
  const authority = () => snapshotSqliteAuthority(settings.dbPath, settings.projectId);
  const create = fields => {
    const created = store.createTask({ id: 'seed-' + randomUUID(), title: 'Fixture task',
      acceptance: 'Inspect the existing fixture.', ...fields }, context());
    return store.getTask(created.target.id);
  };
  const activate = () => {
    const task = create({ role: CHIEF.id });
    store.claimTask(task.id, {}, context(task));
  };
  const policy = (upsert, remove = []) => store.updateRolePolicy({ upsert, remove }, {
    actor: A, requestId: randomUUID(), expectedPolicyRevision: store.getRolePolicy().header?.revision ?? null,
  });
  return { transport, store, settings, call, authority, create, activate, policy };
}

async function refused(f, operation, input, code = 'ROLE_NOT_FOUND') {
  const before = f.authority();
  const result = await f.call(operation, input);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error?.code, code, JSON.stringify(result));
  assert.deepEqual(f.authority(), before, 'A refused role must not change any durable authority.');
  assert.equal(f.store.getRequest(input.requestId), null);
  if (f.transport === 'MCP') assert.equal(result.effect, 'absent', JSON.stringify(result));
}
async function accepted(f, operation, input) {
  const result = await f.call(operation, input);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(f.store.getRequest(input.requestId));
  return result;
}

for (const transport of ['CLI', 'MCP']) {
  test(transport + ' create and edit reject unknown profile roles without partial effects', { timeout: 15000 }, async t => {
    const f = await fixture(t, transport, [CHIEF, WORK]);
    await refused(f, 'create', createInput({ role: 'missing-role' }));
    const task = f.create({ role: WORK.id });
    await refused(f, 'edit', editInput(task, { title: 'Must not be saved', role: 'missing-role' }));
    const claimed = f.store.claimTask(task.id, {}, context(task));
    const occupied = f.store.getTask(claimed.target.id);
    assert.ok(occupied.assignment);
    const pending = createInput({ role: WORK.id });
    await accepted(f, 'create', pending);
    assert.equal(f.store.getTask(pending.id).assignment, null, 'Creating unassigned work does not consume role capacity.');
    const named = f.create({});
    await accepted(f, 'edit', editInput(named, { role: WORK.id }));
    assert.equal(f.store.getTask(named.id).role, WORK.id);
  });

  test(transport + ' create and edit use durable roles and replay before current role policy', { timeout: 15000 }, async t => {
    const f = await fixture(t, transport, [CHIEF]);
    f.activate();
    f.policy([CHIEF, WORK]);
    const created = createInput({ role: WORK.id });
    await accepted(f, 'create', created);
    const task = f.create({ role: CHIEF.id }), changed = editInput(task, { role: WORK.id });
    await accepted(f, 'edit', changed);
    f.policy([], [WORK.id]);
    const before = f.authority();
    for (const [operation, input] of [['create', created], ['edit', changed]]) {
      const replay = await accepted(f, operation, input);
      assert.equal(replay.replayed, true, JSON.stringify(replay));
    }
    assert.deepEqual(f.authority(), before, 'Historical replay must not repeat a mutation.');
    await refused(f, 'create', createInput({ role: WORK.id }), 'ROLE_NOT_CONFIGURED');
    await refused(f, 'edit', editInput(f.store.getTask(task.id), { role: WORK.id }), 'ROLE_NOT_CONFIGURED');
    await accepted(f, 'edit', editInput(f.store.getTask(task.id), { title: 'Neutral edit keeps retired role' }));
    assert.equal(f.store.getTask(task.id).role, WORK.id);
    await accepted(f, 'edit', editInput(f.store.getTask(task.id), { role: null }));
    retireLegacyRolePolicy(f.store, f.settings, { upsert: [], remove: [CHIEF.id] }, {
      actor: A, requestId: randomUUID(), expectedPolicyRevision: f.store.getRolePolicy().header.revision,
    });
    assert.equal(f.store.getRolePolicy().header.roleCount, 0);
    await refused(f, 'create', createInput({ role: CHIEF.id }), 'ROLE_NOT_CONFIGURED');
    await refused(f, 'edit', editInput(f.store.getTask(task.id), { role: CHIEF.id }), 'ROLE_NOT_CONFIGURED');
    await accepted(f, 'create', createInput({}));
  });

  test(transport + ' unconfigured projects retain arbitrary roles, defaults and neutral edits', { timeout: 15000 }, async t => {
    for (const roles of [undefined, []]) {
      const f = await fixture(t, transport, roles);
      for (const fields of [{}, { role: null }, { role: 'review résumé' }]) {
        const input = createInput(fields);
        await accepted(f, 'create', input);
        let task = f.store.getTask(input.id);
        assert.equal(task.role, fields.role ?? null);
        await accepted(f, 'edit', editInput(task, { role: 'another unregistered role' }));
        task = f.store.getTask(input.id);
        await accepted(f, 'edit', editInput(task, { title: 'Retain the role on omission' }));
        assert.equal(f.store.getTask(input.id).role, 'another unregistered role');
        await accepted(f, 'edit', editInput(f.store.getTask(input.id), { role: null }));
        assert.equal(f.store.getTask(input.id).role, null);
      }
    }
  });
}

for (const transport of ['CLI', 'MCP']) {
  test(transport + ' held-task resource mismatch reports a known absent effect', { timeout: 15000 }, async t => {
    const f = await fixture(t, transport, [CHIEF, WORK]);
    f.activate();
    f.policy([CHIEF, { ...WORK, scope: 'resource', resource: 'machine-one' }]);
    const task = f.create({ role: WORK.id, resource: 'machine-one' });
    f.store.claimTask(task.id, {}, context(task));
    const held = f.store.getTask(task.id);
    const input = editInput(held, { resource: 'machine-two' });
    const before = f.authority();
    const result = await f.call('edit', input);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error?.code, 'ROLE_RESOURCE_MISMATCH', JSON.stringify(result));
    assert.deepEqual(f.authority(), before, 'The known scope refusal must not change durable authority.');
    assert.equal(f.store.getRequest(input.requestId), null);
    assert.equal(result.effect, 'absent', JSON.stringify(result));
  });
}
