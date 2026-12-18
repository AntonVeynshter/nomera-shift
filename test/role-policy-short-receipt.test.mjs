import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { detailWriter } from '../src/format.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { normalizeRolePolicyOperation, runRolePolicyCaller } from '../src/role-policy-cli.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Short policy holder' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Other actor' };
const AUTHORITY = 'policy-administrator', NOW = 2_000_000_000_000, DAY = 86400000;
const role = (id, extra = {}) => ({ id, title: id, capacity: 1, criticality: 'normal',
  scope: 'project', resource: null, ...extra });
const input = (revision, delta, requestId = randomUUID()) => ({
  requestId, expectedPolicyRevision: revision, delta,
});
const fits = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8') <= 1792;

function fixture(t, projectId = 'short-policy-fixture') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-short-policy-')));
  const initial = initializeProject(root, { id: projectId });
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const roles = [role(AUTHORITY), role('work')];
  Object.assign(config, { roles, policy: { rolePolicyAuthorityRoleIds: [AUTHORITY] } });
  fs.writeFileSync(file, JSON.stringify(config) + '\n');
  const profile = loadProject(root), handles = [], cleanup = [], stats = { opens: 0, closes: 0, calls: 0 };
  let now = NOW;
  const settings = taskStoreOptions(profile);
  const store = openStore({ ...settings, initialize: true, now: () => now, leaseMs: 60000,
    authorize: () => true, rolePolicyAuthority: { roleIds: [AUTHORITY] },
    rolePolicies: Object.fromEntries(roles.map(value => [value.id, value])) });
  handles.push(store);
  const taskId = randomUUID();
  const created = store.createTask({ id: taskId, role: AUTHORITY, title: 'Actual held policy authority',
    acceptance: 'Use a current native assignment.' }, { actor: A, requestId: randomUUID() });
  assert.equal(created.target.kind, 'task', 'This cohort requires the actual native short-receipt backend.');
  const fresh = store.getTask(taskId);
  store.claimTask(taskId, {}, { actor: A, requestId: randomUUID(), expectedRevision: fresh.revision,
    assignmentId: fresh.assignment?.id ?? null, assignmentGeneration: fresh.assignmentGeneration });
  const held = store.getTask(taskId);
  assert.equal(held.assignment.holder.sessionUuid, A.sessionUuid);
  const seeded = store.updateRolePolicy({ upsert: roles, remove: [] },
    { actor: A, requestId: randomUUID(), expectedPolicyRevision: null });
  assert.equal(seeded.target.kind, 'role_policy');
  assert.equal(seeded.result.policyRevision, 1);

  const callerOpen = options => {
    stats.opens++;
    const actual = openStore({ ...options, now: () => now }); handles.push(actual);
    return { ...actual, updateRolePolicy(...args) { stats.calls++; return actual.updateRolePolicy(...args); },
      close() { stats.closes++; return actual.close(); } };
  };
  t.after(async () => {
    const failures = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { failures.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { failures.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Short policy fixture cleanup failed.');
  });
  return { root, initial, profile, store, callerOpen, cleanup, stats,
    advance: value => { now += value; },
    events: () => store.events({ limit: 1000 }).items,
    receipt: requestId => store.getRequest(requestId).result,
  };
}

async function cli(f, action, operand, actor = A, runtime = {}) {
  const args = ['role', action, ...(action === 'retire' ? [operand.roleId] : []),
    '--project', f.root, '--agent-id', actor.sessionUuid, '--agent', actor.name,
    '--request-id', operand.requestId, '--policy-revision', String(operand.expectedPolicyRevision)];
  if (Object.hasOwn(operand, 'delta')) args.push('--delta', JSON.stringify(operand.delta));
  if (Object.hasOwn(operand, 'role')) args.push('--definition', JSON.stringify(operand.role));
  const result = await runCLI(args, { cwd: f.root, env: {}, openStore: f.callerOpen, ...runtime });
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
  return { value: JSON.parse(result.output), exitCode: result.exitCode };
}

function assertLive(value, original, replayed) {
  assert.equal(value.committed, true);
  assert.equal(value.replayed, replayed);
  assert.equal(value.projectId, original.projectId);
  assert.equal(value.requestId, original.requestId);
  assert.equal(value.eventSeq, original.eventSeq);
  assert.equal(value.policyRevision, original.result.policyRevision);
  assert.equal(value.roleCount, original.result.roleCount);
  assert.equal(Object.hasOwn(value, 'header'), false);
  assert.equal(Object.hasOwn(value, 'changed'), false);
  assert.equal(Object.hasOwn(value, 'removed'), false);
}

async function helper(f, operand, runtime = {}) {
  return runRolePolicyCaller(f.profile, normalizeRolePolicyOperation('policy-update', operand), A, {
    operationContext: createExecutionContext(), openStore: f.callerOpen,
    writerFactory: detailWriter, fits, ...runtime,
  });
}

async function connect(f, ports = {}) {
  const frames = [];
  const server = createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
    taskStore: f.callerOpen, ...ports });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'short-role-policy', version: '1' }, {
    capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
  });
  const bounded = async promise => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Short policy SDK fixture timed out.')), 5000);
    })]); } finally { clearTimeout(timer); }
  };
  let serving;
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { if (serving) await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  serving = await serveStdio(() => server, { transport: serverWire });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), 'modern');
  return async operand => {
    const from = frames.length;
    await bounded(client.callTool({ name: 'shift_roles_policy_update', arguments: operand }));
    const frame = frames.slice(from).findLast(value => value.result?.content);
    assert.ok(frame?.result?.content);
    assert.equal(frame.error, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8') <= 2048,
      'The actual SDK frame, including its RPC ID and server metadata, must fit.');
    const value = JSON.parse(frame.result.content[0].text);
    assert.equal(frame.result.isError === true, value.ok === false);
    return value;
  };
}

async function completeDetail(f, ref) {
  let offset = 0, text = '';
  for (let n = 0; n < 100; n++) {
    const result = await runCLI(['details', 'show', ref, '--project', f.root, '--offset', String(offset)],
      { cwd: f.root, env: {} });
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    const page = JSON.parse(result.output);
    assert.equal(page.detail, ref); assert.equal(page.offset, offset);
    text += page.chunk;
    if (page.nextOffset === null) return JSON.parse(text);
    assert.ok(page.nextOffset > offset); offset = page.nextOffset;
  }
  assert.fail('Finite short policy detail did not reach EOF.');
}

test('CLI explicit policy operations preserve actual native short results and zero counts', async t => {
  const f = fixture(t);
  const operations = [
    ['create', { requestId: randomUUID(), expectedPolicyRevision: 1, role: role('new') }],
    ['update', { requestId: randomUUID(), expectedPolicyRevision: 2, role: role('new', { title: 'Changed' }) }],
    ['policy-update', input(3, { coordinatorSessionUuids: [] })],
    ['retire', { requestId: randomUUID(), expectedPolicyRevision: 4, roleId: 'new' }],
  ];
  for (const [action, operand] of operations) {
    const result = await cli(f, action, operand);
    assert.equal(result.exitCode, 0, JSON.stringify(result.value));
    const original = f.receipt(operand.requestId);
    assertLive(result.value, original, false);
    assert.deepEqual(result.value.result, original.result);
    assert.deepEqual(result.value.target, { kind: 'role_policy', id: f.profile.projectId });
    assert.equal(result.value.revision, original.revision);
  }
  const raw = f.receipt(operations[2][1].requestId);
  assert.equal(raw.result.changedCount, 0); assert.equal(raw.result.removedCount, 0);
  assert.deepEqual(f.stats, { opens: 4, closes: 4, calls: 4 });
});

test('CLI exact short policy replay retains its original revision after later policy and lease changes', async t => {
  const f = fixture(t), operand = input(1, { upsert: [{ id: 'historic', capacity: 2 }] });
  assert.equal((await cli(f, 'policy-update', operand)).exitCode, 0);
  const original = f.receipt(operand.requestId);
  f.store.updateRolePolicy({ upsert: [role('later')] },
    { actor: A, requestId: randomUUID(), expectedPolicyRevision: 2 });
  f.advance(60001);
  const before = f.events(), current = f.store.getRolePolicy();
  const replay = await cli(f, 'policy-update', operand);
  assert.equal(replay.exitCode, 0, JSON.stringify(replay.value));
  assertLive(replay.value, original, true);
  assert.equal(replay.value.policyRevision, 2);
  assert.equal(current.header.revision, 3);
  assert.deepEqual(replay.value.result, original.result);
  assert.deepEqual(f.receipt(operand.requestId), original);
  assert.deepEqual(f.events(), before); assert.deepEqual(f.store.getRolePolicy(), current);
});

test('CLI expired policy result checks original canonical input before known journal completion', async t => {
  const f = fixture(t), operand = input(1, { upsert: [role('historic')] });
  assert.equal((await cli(f, 'policy-update', operand)).exitCode, 0);
  const original = f.receipt(operand.requestId);
  f.store.updateRolePolicy({ upsert: [role('later')] },
    { actor: A, requestId: randomUUID(), expectedPolicyRevision: 2 });
  f.advance(DAY + 1);
  const before = f.events(), current = f.store.getRolePolicy();
  const done = await cli(f, 'policy-update', operand);
  assert.equal(done.exitCode, 1);
  assert.equal(done.value.error.code, 'ALREADY_COMMITTED');
  assert.equal(done.value.committed, true); assert.equal(done.value.effect, 'committed');
  assert.equal(done.value.replayed, false); assert.equal(done.value.retryable, false);
  assert.equal(done.value.requestId, operand.requestId); assert.equal(done.value.eventSeq, original.eventSeq);
  assert.equal(done.value.revision, original.revision); assert.equal(done.value.currentRevision, current.header.revision);
  assert.equal(Object.hasOwn(done.value, 'result'), false);
  assert.equal(Object.hasOwn(done.value, 'roleCount'), false);
  for (const [changed, actor] of [
    [{ ...operand, delta: { upsert: [role('different')] } }, A],
    [{ ...operand, delta: { ...operand.delta, remove: [] } }, A],
    [operand, B],
  ]) {
    const refused = await cli(f, 'policy-update', changed, actor);
    assert.equal(refused.value.error.code, 'REQUEST_ID_CONFLICT', JSON.stringify(refused.value));
    assert.notEqual(refused.value.committed, true);
  }
  assert.deepEqual(f.events(), before); assert.deepEqual(f.store.getRolePolicy(), current);
});

test('short policy receipt survives a real committed operation followed by formatter failure', async t => {
  const f = fixture(t), operand = input(1, { upsert: [role('formatted')] });
  const result = await helper(f, operand, { afterResult() { throw new Error('Private formatter failure'); } });
  assert.equal(result.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
  assert.equal(result.error.causeCode, 'ROLE_POLICY_OPERATION_FAILED');
  assertLive(result, f.receipt(operand.requestId), false);
  assert.equal(JSON.stringify(result).includes('Private formatter'), false);
  assert.deepEqual(f.stats, { opens: 1, closes: 1, calls: 1 });
});

test('short policy receipt survives one actual connection close failure', async t => {
  const f = fixture(t), operand = input(1, { upsert: [role('closed')] });
  const result = await helper(f, operand, { openStore(options) {
    const actual = f.callerOpen(options);
    return { ...actual, close() { actual.close(); throw new Error('Private close failure'); } };
  } });
  assert.equal(result.error.code, 'STORE_CLOSE_FAILED');
  assertLive(result, f.receipt(operand.requestId), false);
  assert.deepEqual(f.stats, { opens: 1, closes: 1, calls: 1 });
});

test('short policy keeps original receipt and primary deadline when detail and close phases cannot finish', async t => {
  const f = fixture(t, 'p'.repeat(96));
  const operand = input(1, { coordinatorSessionUuids: [] }, 'r' + '\u0001'.repeat(199));
  let elapsed = 0, publications = 0;
  const context = createExecutionContext({ deadlineMs: 100 }, { now: () => elapsed });
  const result = await helper(f, operand, { operationContext: context,
    openStore(options) {
      assert.equal(options.operationContext, context);
      const actual = f.callerOpen(options);
      return { ...actual, updateRolePolicy(...args) {
        const received = actual.updateRolePolicy(...args); elapsed = 100; return received;
      }, close() { actual.close(); throw new Error('Private secondary cleanup failure'); } };
    },
    writerFactory() { publications++; assert.fail('Expired output may not start detail publication.'); },
  });
  assert.equal(result.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
  assert.equal(result.error.causeCode, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(result.cleanupFailed, true);
  assertLive(result, f.receipt(operand.requestId), false);
  assert.equal(publications, 0); assert.equal(fits(result), true);
  assert.deepEqual(f.stats, { opens: 1, closes: 1, calls: 1 });
});

test('actual SDK short policy compaction retains zero counts and one complete immutable detail', { timeout: 15000 }, async t => {
  const f = fixture(t, 'p'.repeat(96));
  let publications = 0;
  const call = await connect(f, { taskDetailWriter(profile, options) {
    const write = detailWriter(profile, options);
    return value => { publications++; return write(value); };
  } });
  const operand = input(1, { coordinatorSessionUuids: [] }, 'r' + '\u0001'.repeat(150));
  const result = await call(operand), original = f.receipt(operand.requestId);
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.shortened, true);
  assertLive(result, original, false);
  assert.equal(result.changedCount, 0); assert.equal(result.removedCount, 0);
  assert.equal(publications, 1);
  const files = fs.readdirSync(path.join(f.root, '.nomera-shift', 'details'))
    .filter(name => /^[0-9a-f-]{36}\.json$/.test(name));
  assert.equal(files.length, 1);
  const full = await completeDetail(f, result.detail);
  assert.deepEqual(full.result, original.result);
  assert.equal(full.requestId, operand.requestId);
  assert.deepEqual(full.target, original.target);
  assert.equal(full.digest, original.digest);
  assert.equal(full.revision, original.revision);
  assertLive(full, original, false);
  assert.deepEqual(f.stats, { opens: 1, closes: 1, calls: 1 });
});

test('actual SDK journal completion preserves original sequence, current revision and a secondary close failure', { timeout: 15000 }, async t => {
  const f = fixture(t), operand = input(1, { upsert: [role('historic-mcp')] });
  assert.equal((await cli(f, 'policy-update', operand)).exitCode, 0);
  const original = f.receipt(operand.requestId);
  f.store.updateRolePolicy({ upsert: [role('later-mcp')] },
    { actor: A, requestId: randomUUID(), expectedPolicyRevision: 2 });
  f.advance(DAY + 1);
  const before = f.events();
  const call = await connect(f, { taskStore(options) {
    const actual = f.callerOpen(options);
    return { ...actual, close() { actual.close(); throw new Error('Private journal close failure'); } };
  } });
  const result = await call(operand);
  assert.equal(result.ok, false); assert.equal(result.error.code, 'ALREADY_COMMITTED');
  assert.equal(result.committed, true); assert.equal(result.replayed, false);
  assert.equal(result.cleanupFailed, true); assert.equal(result.effect, 'committed');
  assert.equal(result.revision, original.revision); assert.equal(result.eventSeq, original.eventSeq);
  assert.equal(result.currentRevision, 3);
  assert.equal(Object.hasOwn(result, 'result'), false);
  assert.deepEqual(f.events(), before);
});

test('a malformed short policy response stays unknown despite a completed underlying native write', async t => {
  const f = fixture(t), operand = input(1, { upsert: [role('malformed-response')] });
  const result = await helper(f, operand, { openStore(options) {
    const actual = f.callerOpen(options);
    return { ...actual, updateRolePolicy(...args) {
      const received = actual.updateRolePolicy(...args);
      return { ...received, result: { ...received.result,
        target: { ...received.result.target, id: 'different-project' } } };
    } };
  } });
  assert.equal(result.error.code, 'ROLE_POLICY_RESULT_INVALID');
  assert.equal(result.effect, 'unknown'); assert.notEqual(result.committed, true);
  assert.equal(f.receipt(operand.requestId).target.id, f.profile.projectId);
  assert.deepEqual(f.stats, { opens: 1, closes: 1, calls: 1 });
});
