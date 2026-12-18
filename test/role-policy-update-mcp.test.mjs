// Public caller controls for the native 61b held-role policy contract.
// This file is source-only preparation until the coherent Store/caller subject is qualified.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { detailWriter } from '../src/format.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { ShiftError } from '../src/errors.mjs';
import { VERSION } from '../src/version.mjs';

const EXPECTED_SERVER_INFO = { name: 'nomera-shift-mcp', version: VERSION };
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Policy caller A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Policy caller B' };
const CHIEF = 'shift-chief-architect', KEEPER = 'shift-decision-keeper';
const NOW = 2_000_000_000_000, LEASE = 60_000;
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const names = ['shift_roles_policy_update'];
const fullRole = (id, extra = {}) => ({ id, title: 'Complete ' + id, capacity: 2,
  criticality: 'high', scope: 'resource', resource: 'build-one',
  description: 'Keep the complete description.', instructions: 'Keep the complete instructions.', ...extra });
const authorityRoles = () => [CHIEF, KEEPER].map(id => ({
  id, title: id, capacity: 1, criticality: 'critical', scope: 'project', resource: null,
}));
const ctx = (actor, task, requestId = randomUUID()) => ({ actor, requestId,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });
const policyInput = (expectedPolicyRevision, delta) => ({
  requestId: randomUUID(), expectedPolicyRevision, ...(delta === undefined ? {} : { delta }),
});

function fixture(t, initialRoles = [...authorityRoles(), fullRole('work')]) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-policy-callers-')));
  const profile = initializeProject(root, { id: 'policy-callers' });
  const settings = taskStoreOptions(profile), cleanup = [], handles = [], creationRequests = [];
  let now = NOW, expectedAuthorityRoleIds = [CHIEF, KEEPER];
  const selectedProfile = changes => {
    const file = path.join(root, '.nomera-shift', 'profile.json');
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(value, changes);
    fs.writeFileSync(file, JSON.stringify(value) + '\n');
  };
  selectedProfile({ roles: initialRoles, policy: { rolePolicyAuthorityRoleIds: [CHIEF, KEEPER] } });
  const nativeOptions = { ...settings, now: () => now, leaseMs: LEASE,
    rolePolicies: Object.fromEntries([...authorityRoles(), ...initialRoles].map(role => [role.id, role])),
    rolePolicyAuthority: { roleIds: [CHIEF, KEEPER] }, authorize: () => true };
  const open = extra => {
    const handle = openStore({ ...nativeOptions, ...extra }); handles.push(handle); return handle;
  };
  const store = open({ initialize: true });
  const callerOpen = options => {
    assert.equal(options.initialize, false);
    assert.equal(options.adapter, 'sqlite');
    assert.equal(options.projectId, settings.projectId);
    assert.deepEqual(options.rolePolicyAuthority, { roleIds: expectedAuthorityRoleIds });
    const handle = openStore({ ...options, now: () => now }); handles.push(handle); return handle;
  };
  const hold = (role = CHIEF, actor = A) => {
    const request = ctx(actor);
    creationRequests.push(request.requestId);
    const created = store.createTask({ id: randomUUID(), role, title: 'Hold the actual administrative role',
      acceptance: 'Use the native current lease and assignment.' }, request);
    const task = store.getTask(created.target.id);
    const claimed = store.claimTask(task.id, {}, ctx(actor, task));
    return store.getTask(claimed.target.id);
  };
  t.after(async () => {
    const failures = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { failures.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { failures.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Policy fixture cleanup failed.');
  });
  return { root, profile, settings, store, cleanup, open, callerOpen, hold, selectedProfile, creationRequests,
    expectAuthorityRoleIds: ids => { expectedAuthorityRoleIds = ids; },
    advance: amount => { now += amount; },
    events: () => store.events({ limit: 1000 }).items,
    nativeSeed(requestId = randomUUID(), actor = A, input = { upsert: initialRoles, remove: [] }) {
      return store.updateRolePolicy(input, { actor, requestId, expectedPolicyRevision: null });
    },
  };
}
async function cli(f, action, input, actor = A, runtime = {}) {
  const args = ['role', action, ...(action === 'retire' ? [input.roleId] : []),
    '--project', f.root, '--agent-id', actor.sessionUuid, '--agent', actor.name,
    '--request-id', input.requestId, '--policy-revision', String(input.expectedPolicyRevision)];
  if (Object.hasOwn(input, 'delta')) args.push('--delta', JSON.stringify(input.delta));
  if (Object.hasOwn(input, 'role')) args.push('--definition', JSON.stringify(input.role));
  const result = await runCLI(args, { cwd: f.root, env: {}, openStore: f.callerOpen, ...runtime });
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
  return { value: JSON.parse(result.output), exitCode: result.exitCode };
}
async function complete(f, value) {
  if (!value.detail) return value;
  let offset = 0, text = '';
  for (let count = 0; count < 100; count++) {
    const result = await runCLI(['details', 'show', value.detail, '--project', f.root, '--offset', String(offset)],
      { cwd: f.root, env: {} });
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    const page = JSON.parse(result.output);
    assert.equal(page.detail, value.detail);
    assert.equal(page.offset, offset);
    text += page.chunk;
    if (page.nextOffset === null) return JSON.parse(text);
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.fail('The finite detail payload did not reach EOF.');
}
function assertReceipt(value, receipt, replayed) {
  assert.equal(value.requestId, receipt.requestId);
  assert.equal(value.projectId, receipt.result.projectId);
  assert.equal(value.eventSeq, receipt.result.eventSeq);
  assert.equal(value.policyRevision, receipt.result.result.policyRevision);
  assert.equal(value.roleCount, receipt.result.result.roleCount);
  assert.equal(receipt.result.target.kind, 'role_policy');
  assert.equal(receipt.result.target.id, value.projectId);
  assert.equal(value.replayed, replayed);
  assert.equal(value.committed, true);
}
function assertPolicyIntent(f, receipt, expectedPolicyRevision, input, actor = A) {
  const digest = createHash('sha256').update(canonicalJSON({
    projectId: f.settings.projectId, operation: 'role_policy_update',
    actor: { ...actor, role: actor.role ?? null }, expectedPolicyRevision, input,
  })).digest('hex');
  assert.equal(receipt.operation, 'role_policy_update');
  assert.equal(receipt.digest, digest, 'The saved original input and bound actor determine the native intent.');
  assert.equal(receipt.result.digest, digest);
  assert.equal(receipt.result.operation, 'role_policy_update');
  assert.equal(receipt.result.actorId, actor.sessionUuid);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'header'), false);
  assert.equal(Object.hasOwn(receipt.result, 'changed'), false);
  assert.equal(Object.hasOwn(receipt.result, 'removed'), false);
}

async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Paired MCP fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}
async function connect(f, server, era = 'legacy') {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [], pending = new Map();
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'paired-five-test', version: '1' }, {
    capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  if (era === 'modern') {
    const discovery = sent.find(message => message.method === 'server/discover');
    assert.ok(discovery);
    assert.equal(discovery.params?._meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
    const response = frames.find(message => message.id === discovery.id);
    assert.equal(response?.error, undefined);
    assert.ok(response?.result?.supportedVersions.includes('2026-07-28'));
    assert.equal(response.result.resultType, 'complete');
    assert.deepEqual(response.result._meta?.['io.modelcontextprotocol/serverInfo'], EXPECTED_SERVER_INFO);
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
    assert.equal(sent.some(message => message.method === 'initialize'), false);
  } else {
    const initialization = sent.find(message => message.method === 'initialize');
    assert.ok(initialization);
    const response = frames.find(message => message.id === initialization.id);
    assert.equal(response?.error, undefined);
    assert.equal(response?.result?.protocolVersion, '2025-11-25');
    assert.deepEqual(response.result.serverInfo, EXPECTED_SERVER_INFO);
  }
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    if (pending.has(message.id)) { pending.get(message.id)(message); return; }
    return receive?.(message, ...rest);
  };
  return {
    client, frames,
    async call(name, input, maximum = false) {
      let frame;
      if (maximum) {
        const template = sent.findLast(value => value.method === 'tools/call');
        assert.ok(template);
        const id = '"'.repeat(255);
        const answer = new Promise(resolve => pending.set(id, resolve));
        try {
          await wire.send({ ...structuredClone(template), id, params: { ...structuredClone(template.params), name, arguments: input } });
          frame = await bounded(answer);
          assert.equal(frame.id, id);
        } finally { pending.delete(id); }
      } else {
        await bounded(client.callTool({ name, arguments: input }));
        frame = frames.findLast(value => value.result?.content);
      }
      assert.ok(frame?.result?.content);
      if (era === 'modern') {
        assert.equal(frame.result.resultType, 'complete');
        assert.deepEqual(frame.result._meta?.['io.modelcontextprotocol/serverInfo'], EXPECTED_SERVER_INFO);
      } else {
        assert.equal(Object.hasOwn(frame.result, 'resultType'), false);
        assert.equal(frame.result._meta?.['io.modelcontextprotocol/serverInfo'], undefined);
      }
      assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
      return JSON.parse(frame.result.content[0].text);
    },
  };
}


async function readCatalogue(session) {
  const tools = [], seen = new Set();
  let cursor;
  for (let pageNumber = 0; pageNumber < 128; pageNumber++) {
    // Works with the installed SDK's aggregate list and explicit page results.
    const page = await bounded(session.client.listTools(cursor === undefined ? {} : { cursor }));
    assert.ok(Array.isArray(page.tools));
    tools.push(...page.tools);
    assert.ok(bytes(session.frames.at(-1)) <= 65536);
    if (page.nextCursor === undefined) {
      assert.equal(new Set(tools.map(item => item.name)).size, tools.length);
      return { tools };
    }
    assert.equal(typeof page.nextCursor, 'string');
    assert.equal(seen.has(page.nextCursor), false, 'Catalogue cursor must advance.');
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  assert.fail('The finite catalogue did not reach its final page.');
}

for (const era of ['legacy', 'modern']) {
  for (const [actor, revision, code] of [
    [B, 2, 'NOT_AUTHORIZED'], [A, 1, 'ROLE_POLICY_REVISION_CONFLICT'],
  ]) test('MCP reports a definite native policy refusal without a write: ' + era + ' ' + code, async t => {
    const f = fixture(t), held = f.hold(); f.nativeSeed();
    f.store.updateRolePolicy({ upsert: [fullRole('work', { capacity: 3 })] },
      { actor: A, requestId: randomUUID(), expectedPolicyRevision: 1 });
    const policy = f.store.getRolePolicy(), before = f.events();
    assert.equal(policy.header.revision, 2);
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor, env: {},
      taskStore: f.callerOpen }), era);
    const input = policyInput(revision, { upsert: [fullRole('refused')] });
    const result = await session.call('shift_roles_policy_update', input);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, code);
    assert.equal(result.effect, 'absent');
    assert.notEqual(result.committed, true);
    assert.equal(f.store.getRequest(input.requestId), null);
    assert.deepEqual(f.store.getRolePolicy(), policy);
    assert.deepEqual(f.store.getTask(held.id), held);
    assert.deepEqual(f.events(), before);
  });

  test('caller-bound policy MCP retains exact native intent, bound actor and full fields: ' + era, { timeout: 15000 }, async t => {
    const f = fixture(t); const held = f.hold();
    const inputActor = { ...A };
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: inputActor, env: {},
      taskStore: f.callerOpen }), era);
    inputActor.sessionUuid = B.sessionUuid;
    const catalogue = await readCatalogue(session);
    assert.deepEqual(catalogue.tools.filter(item => names.includes(item.name)).map(item => item.name), names);
    for (const item of catalogue.tools.filter(item => names.includes(item.name))) {
      assert.equal(item.annotations.readOnlyHint, false);
      assert.equal(item.inputSchema.additionalProperties, false);
      assert.equal(Object.hasOwn(item.inputSchema.properties, 'actor'), false);
      assert.equal(Object.hasOwn(item.inputSchema.properties, 'rolePolicyAuthority'), false);
    }
    const seedInput = { upsert: [...authorityRoles(), fullRole('work')], remove: [] };
    const seed = policyInput(null), seeded = f.nativeSeed(seed.requestId, A, seedInput);
    const seedReceipt = f.store.getRequest(seed.requestId);
    assert.deepEqual(seeded, seedReceipt.result);
    assert.equal(seedReceipt.requestId, seed.requestId);
    assert.equal(seeded.projectId, f.settings.projectId);
    assertPolicyIntent(f, seedReceipt, null, seedInput);
    assert.deepEqual(seeded.result, { policyRevision: 1, roleCount: 3, changedCount: 3, removedCount: 0 });
    assert.deepEqual(f.store.getRolePolicy().roles, seedInput.upsert);
    assert.equal(f.events().at(-1).details.authority.taskId, held.id);
    const raw = { preparationClaimRoleIds: [] }, change = policyInput(1, raw);
    const applied = await session.call('shift_roles_policy_update', change);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assertReceipt(applied, f.store.getRequest(change.requestId), false);
    assert.equal(f.events().at(-1).details.authority.taskId, held.id);
    assertPolicyIntent(f, f.store.getRequest(change.requestId), 1, raw);
    const before = f.events(), receipt = f.store.getRequest(change.requestId);
    f.advance(LEASE + 1); f.selectedProfile({ roles: [{ id: 'invalid', unsupported: true }],
      policy: { rolePolicyAuthorityRoleIds: null } });
    f.expectAuthorityRoleIds([]);
    const replay = await session.call('shift_roles_policy_update', change, true);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assertReceipt(replay, receipt, true);
    assert.deepEqual(f.events(), before);
    const conflict = await session.call('shift_roles_policy_update',
      { ...change, delta: { preparationClaimRoleIds: ['work'] } });
    assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
    const fresh = policyInput(f.store.getRolePolicy().header.revision, { preparationClaimRoleIds: [] });
    const refused = await session.call('shift_roles_policy_update', fresh);
    assert.equal(refused.error.code, 'INVALID_ROLE_POLICY');
    assert.equal(f.store.getRequest(fresh.requestId), null);
    assert.deepEqual(f.store.getRequest(change.requestId), receipt);
    assert.deepEqual(f.events(), before);
  });

  test('readonly MCP, public grant fields and unreportable identities cause no policy work: ' + era, { timeout: 15000 }, async t => {
    const f = fixture(t); f.hold(); f.nativeSeed();
    const readonly = await connect(f, createReadOnlyServer({ projectPath: f.root, env: {} }), era);
    const catalog = await readCatalogue(readonly);
    assert.equal(catalog.tools.some(item => names.includes(item.name)), false);
    const input = policyInput(1, { preparationClaimRoleIds: [] }), before = f.events();
    const denied = await readonly.call('shift_roles_policy_update', input);
    assert.equal(denied.error.code, 'MCP_TOOL_NOT_FOUND');
    let opened = 0;
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
      taskStore(options) { opened++; return f.callerOpen(options); } }), era);
    for (const extra of [{ actor: B }, { rolePolicyAuthority: { roleIds: [CHIEF] } },
      { operationContext: {} }, { projectPath: f.root }, { initializationAuthorized: true }]) {
      const refused = await session.call('shift_roles_policy_update', { ...input, ...extra });
      assert.equal(refused.error.code, 'ROLE_POLICY_INPUT_INVALID');
      assert.equal(refused.effect, 'absent');
    }
    const oversized = await session.call('shift_roles_policy_update',
      { ...input, requestId: '\u0001'.repeat(200) }, true);
    assert.equal(oversized.error.code, 'ROLE_POLICY_OUTPUT_TOO_LARGE');
    assert.equal(oversized.effect, 'absent');
    assert.equal(opened, 0);
    assert.deepEqual(f.events(), before);
  });

  test('MCP publishes one real full policy detail and reconstructs it through existing CLI pages: ' + era, { timeout: 15000 }, async t => {
    const f = fixture(t); f.hold(); f.nativeSeed();
    let calls = 0, closed = 0, written = 0;
    let activeContext;
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
      createOperationContext() { activeContext = createExecutionContext(); return activeContext; },
      taskStore(options) {
        assert.equal(options.operationContext, activeContext);
        const actual = f.callerOpen(options);
        return { ...actual, updateRolePolicy(...args) { calls++; return actual.updateRolePolicy(...args); },
          close() { closed++; actual.close(); } };
      },
      taskDetailWriter(profile, options) {
        assert.equal(options.operationContext, activeContext);
        const write = detailWriter(profile, options);
        return value => { written++; return write(value); };
      },
    }), era);
    const longRole = fullRole('long', { instructions: 'Ø'.repeat(3000) });
    // Native short receipts omit role bodies. This valid escaped identity makes
    // the complete receipt exceed the unchanged 1792-byte application cap.
    const input = { ...policyInput(1, { upsert: [longRole] }), requestId: '\u0001'.repeat(170) };
    const result = await session.call('shift_roles_policy_update', input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.detail, /^details:[0-9a-f-]{36}$/);
    const full = await complete(f, result), receipt = f.store.getRequest(input.requestId);
    assertReceipt(result, receipt, false);
    assert.deepEqual(full, { ok: true, kind: 'role-policy', ...receipt.result,
      policyRevision: receipt.result.result.policyRevision, roleCount: receipt.result.result.roleCount,
      committed: true, replayed: false });
    assertPolicyIntent(f, receipt, 1, input.delta);
    assert.deepEqual(f.store.getRolePolicy({ roleIds: ['long'] }).roles, [longRole]);
    assert.deepEqual([calls, closed, written], [1, 1, 1]);
  });

  test('MCP keeps a complete fitting native policy result after the original clock expires: ' + era, { timeout: 15000 }, async t => {
    const f = fixture(t); f.hold(); f.nativeSeed();
    let elapsed = 0, closed = 0, calls = 0, written = 0;
    const original = createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed });
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
      createOperationContext: () => original,
      taskStore(options) {
        assert.equal(options.operationContext, original);
        const actual = f.callerOpen(options);
        return { ...actual, updateRolePolicy(...args) {
          calls++; const result = actual.updateRolePolicy(...args); elapsed = 1000; return result;
        }, close() { closed++; actual.close(); } };
      },
      taskDetailWriter() { written++; assert.fail('A complete fitting result needs no late publication.'); },
    }), era);
    const input = policyInput(1, { preparationClaimRoleIds: [] });
    const result = await session.call('shift_roles_policy_update', input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assertReceipt(result, f.store.getRequest(input.requestId), false);
    assert.equal(result.policyRevision, 2);
    assert.deepEqual([calls, closed, written], [1, 1, 0]);
  });
}

for (const era of ['legacy', 'modern']) {
  test('project-configured authority through MCP: ' + era, { timeout: 15000 }, async t => {
    const administrator = 'project-maintainer';
    const f = fixture(t, [{ id: administrator, title: 'Project maintainer', capacity: 1,
      criticality: 'critical', scope: 'project', resource: null }, fullRole('work')]);
    f.callerOpen = options => f.open(options);
    f.hold(CHIEF);
    const session = await connect(f, createCallerBoundServer({
      projectPath: f.root, actor: A, env: {}, taskStore: f.callerOpen,
    }), era);
    for (const policy of [
      { coordinatorSessionUuids: [A.sessionUuid] },
      { rolePolicyAuthorityRoleIds: [administrator], coordinatorSessionUuids: [A.sessionUuid] },
    ]) {
      f.selectedProfile({ policy });
      const deniedInput = policyInput(null), before = f.events();
      const denied = await session.call('shift_roles_policy_seed', deniedInput);
      assert.equal(denied.error.code, 'NOT_AUTHORIZED');
      assert.equal(f.store.getRequest(deniedInput.requestId), null);
      assert.deepEqual(f.events(), before);
    }

    const held = f.hold(administrator), seed = policyInput(null);
    const seeded = await session.call('shift_roles_policy_seed', seed);
    assert.equal(seeded.ok, true, JSON.stringify(seeded));
    assertReceipt(seeded, f.store.getRequest(seed.requestId), false);
    assert.equal(f.events().at(-1).details.authority.roleId, administrator);
    assert.equal(f.events().at(-1).details.authority.taskId, held.id);
    const update = policyInput(1, { upsert: [fullRole('custom-created')] });
    const changed = await session.call('shift_roles_policy_update', update);
    assert.equal(changed.ok, true, JSON.stringify(changed));
    const receipt = f.store.getRequest(update.requestId), committed = f.events();

    f.selectedProfile({ roles: null, policy: {
      rolePolicyAuthorityRoleIds: [], coordinatorSessionUuids: [A.sessionUuid],
    } });
    const replay = await session.call('shift_roles_policy_update', update);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assertReceipt(replay, receipt, true);
    const cliReplay = await cli(f, 'policy-update', update);
    assert.equal(cliReplay.exitCode, 0, JSON.stringify(cliReplay));
    assertReceipt(cliReplay.value, receipt, true);
    const fresh = policyInput(2, { upsert: [fullRole('disabled')] });
    const refused = await session.call('shift_roles_policy_update', fresh);
    assert.equal(refused.error.code, 'NOT_AUTHORIZED');
    assert.equal(f.store.getRequest(fresh.requestId), null);
    assert.deepEqual(f.events(), committed);
    assert.deepEqual(f.store.getRequest(update.requestId), receipt);
  });
}
