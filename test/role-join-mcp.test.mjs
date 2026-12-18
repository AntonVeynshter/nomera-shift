import test from 'node:test';
import assert from 'node:assert/strict';
import { retireLegacyRolePolicy } from './support/legacy-role-policy-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const TOOL = 'shift_roles_join';
const NOW = 2_000_000_000_000;
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Join chief' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Join worker' };
const C = { sessionUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Later worker' };
const CHIEF = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
const WORK = { id: 'join-work', capacity: 1, criticality: 'high' };
const JOIN_INPUT = { continueExisting: true, selection: { kind: 'role-join-v1' } };
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
const context = (actor, task, requestId = randomUUID()) => ({
  actor, requestId, ...(task ? {
    expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}),
});

function setupTask(store, receipt) {
  assert.equal(receipt.target.kind, 'task');
  // This is an immediate setup/effect read, never a historical receipt reconstruction.
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

function originalRequest(profile, operation, taskId, input, context) {
  return { projectId: profile.projectId, operation, targetId: taskId,
    actor: { sessionUuid: context.actor.sessionUuid.toLowerCase(),
      name: context.actor.name, role: context.actor.role ?? null },
    expectedRevision: context.expectedRevision ?? null,
    assignmentId: context.assignmentId ?? null,
    ...(context.assignmentGeneration === undefined ? {} : { assignmentGeneration: context.assignmentGeneration }),
    input: structuredClone(input) };
}

function assertNativeIntent(receipt, original) {
  assert.equal(receipt.operation, original.operation);
  assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON(original)).digest('hex'));
  assert.equal(receipt.result.digest, receipt.digest);
  assert.equal(receipt.result.projectId, original.projectId);
  assert.equal(receipt.result.actorId, original.actor.sessionUuid);
  assert.deepEqual(receipt.result.target, { kind: 'task', id: original.targetId });
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);
}

function fixture(t, roles = [WORK]) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-join-mcp-')));
  const profile = initializeProject(root, { id: 'join-mcp' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configure = patch => {
    const current = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    fs.writeFileSync(profileFile, JSON.stringify({
      ...current, ...patch, policy: { ...current.policy, ...(patch.policy ?? {}) },
    }) + '\n');
  };
  configure({ roles });
  let now = NOW, opens = 0;
  const trace = [], dispatches = [], cleanup = [], ids = [];
  const raw = options => openStore({ ...options, now: () => now, leaseMs: 60_000 });
  // Public Store APIs establish fixture state; the actual transports receive their own grants.
  const store = raw({ ...taskStoreOptions(profile), initialize: true, authorize: () => true,
    rolePolicyAuthority: { roleIds: [CHIEF.id] },
    rolePolicies: Object.fromEntries(roles.map(role => [role.id, { capacity: role.capacity }])),
  });
  const open = options => {
    opens += 1;
    const handle = raw(options);
    for (const name of ['getRoleContext', 'claimTask', 'takeoverTask']) {
      const original = handle[name].bind(handle);
      handle[name] = (...args) => {
        trace.push(name);
        if (name === 'claimTask' || name === 'takeoverTask') dispatches.push(structuredClone({
          operation: name === 'claimTask' ? 'claim' : 'takeover',
          taskId: args[0], input: args[1], context: args[2],
        }));
        return original(...args);
      };
    }
    return handle;
  };
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      try { store.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    }
  });
  const create = (input = {}) => {
    const task = setupTask(store, store.createTask({
      id: randomUUID(), role: WORK.id, title: 'Join existing work',
      acceptance: 'Preserve task, assignment and operation identities.', ...input,
    }, context(A)));
    ids.push(task.id);
    return task;
  };
  const snapshot = () => ({
    tasks: ids.map(id => store.getTask(id)), events: store.events({ limit: 1000 }).items,
    policy: store.getRolePolicy(), profile: fs.readFileSync(profileFile, 'utf8'),
  });
  const update = (input, { legacy = false } = {}) => {
    const updateContext = {
      actor: A, requestId: randomUUID(), expectedPolicyRevision: store.getRolePolicy().header?.revision ?? null,
    };
    return legacy
      ? retireLegacyRolePolicy(store, { ...taskStoreOptions(profile), now: () => now }, input, updateContext)
      : store.updateRolePolicy(input, updateContext);
  };
  const cli = async (input, actor = B) => {
    const args = ['role', 'join', '--request-id', input.requestId];
    if (input.expectedRevision !== undefined) args.push('--revision', String(input.expectedRevision));
    if (input.assignmentId !== undefined && input.assignmentId !== null) args.push('--assignment', input.assignmentId);
    if (input.assignmentGeneration !== undefined) args.push('--generation', String(input.assignmentGeneration));
    const result = await runCLI(args, {
      cwd: root, env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name }, openStore: open,
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  return { root, profile, store, open, trace, dispatches, cleanup, configure, create, snapshot, update, cli,
    opens: () => opens, advance: ms => { now += ms; } };
}

function durableFixture(t) {
  const f = fixture(t, [CHIEF]);
  const chief = f.create({ role: CHIEF.id });
  f.chief = setupTask(f.store, f.store.claimTask(chief.id, {}, context(A, chief)));
  f.update({ upsert: [CHIEF, WORK] });
  f.configure({ roles: [] });
  return f;
}

async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Role join MCP fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}

async function connect(f, era, actor = B) {
  const server = createCallerBoundServer({
    projectPath: f.root, actor,
    env: { NOMERA_SHIFT_SESSION_ID: C.sessionUuid, NOMERA_SHIFT_AGENT: C.name }, taskStore: f.open,
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'role-join-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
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
  return {
    client, frames,
    async call(input) {
      const from = frames.length;
      await bounded(client.callTool({ name: TOOL, arguments: input }));
      const frame = frames.slice(from).findLast(value => value.result?.content);
      assert.ok(frame?.result?.content, 'The real SDK must return a tool result.');
      assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
      const result = JSON.parse(frame.result.content[0].text);
      assert.equal(frame.result.isError === true, result.ok === false);
      return result;
    },
  };
}

async function refused(f, session, input, code) {
  const before = f.snapshot(), prior = f.store.getRequest(input.requestId);
  const result = await session.call(input);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error?.code, code, JSON.stringify(result));
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.store.getRequest(input.requestId), prior);
  return result;
}

for (const era of ['legacy', 'modern']) {
  test('MCP role join preserves invalid role registry code before Store: ' + era, async t => {
    const f = fixture(t);
    f.create();
    const session = await connect(f, era);
    const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
    const profileBytes = fs.readFileSync(profileFile);
    const input = { requestId: randomUUID() };
    assert.equal(f.opens(), 0);
    assert.deepEqual(f.trace, []);
    try {
      f.configure({ roles: { invalid: 'A role registry must be an array.' } });
      const before = f.snapshot();
      assert.equal(f.store.getRequest(input.requestId), null);
      const result = await session.call(input);
      assert.deepEqual(f.snapshot(), before);
      assert.equal(f.store.getRequest(input.requestId), null);
      assert.equal(f.opens(), 0);
      assert.deepEqual(f.trace, []);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.effect, 'absent', JSON.stringify(result));
      assert.equal(result.requestId, input.requestId);
      assert.equal(result.error.code, 'INVALID_ROLE_REGISTRY', JSON.stringify(result));
    } finally {
      fs.writeFileSync(profileFile, profileBytes);
    }
  });

  test('MCP role join discovers durable-only work with an empty profile and a bound actor: ' + era,
    { timeout: 20_000 }, async t => {
      const f = durableFixture(t), task = f.create();
      const actor = { ...B }, session = await connect(f, era, actor);
      actor.sessionUuid = C.sessionUuid;
      actor.name = C.name;
      const before = f.snapshot(), definitions = [];
      let cursor;
      do {
        const page = await bounded(session.client.listTools(cursor === undefined ? {} : { cursor }));
        definitions.push(...page.tools);
        assert.ok(bytes(session.frames.at(-1)) <= 65536);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      const definition = definitions.find(value => value.name === TOOL);
      assert.ok(definition);
      assert.equal(definition.annotations.readOnlyHint, false);
      assert.equal(definition.inputSchema.additionalProperties, false);
      assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(),
        ['assignmentGeneration', 'assignmentId', 'expectedPolicyRevision', 'expectedRevision', 'ownerProof', 'requestId']);
      assert.deepEqual(definition.inputSchema.required, ['requestId']);
      assert.deepEqual(f.snapshot(), before);

      // Supplying one fence must not make the other two mandatory.
      const input = { requestId: randomUUID(), expectedRevision: task.revision };
      const original = originalRequest(f.profile, 'claim', task.id, JOIN_INPUT, context(B, task, input.requestId));
      const joined = await session.call(input);
      assert.equal(joined.ok, true, JSON.stringify(joined));
      assert.equal(joined.committed, true);
      assert.equal(joined.replayed, false);
      assert.equal(joined.taskId, task.id);
      const actual = f.store.getTask(task.id), receipt = f.store.getRequest(input.requestId);
      assert.equal(actual.assignment.holder.sessionUuid, B.sessionUuid);
      assert.equal(actual.assignment.holder.name, B.name);
      assert.equal(actual.assignmentGeneration, task.assignmentGeneration + 1);
      assert.equal(actual.run, null);
      assert.deepEqual(actual.runHistory, []);
      assert.deepEqual(actual.acceptance, task.acceptance);
      assert.equal(receipt.operation, 'claim');
      assertNativeIntent(receipt, original);
      assert.equal(original.assignmentId, null);
      assert.equal(original.assignmentGeneration, 0);
      assert.equal(joined.revision, receipt.result.revision);
      assert.deepEqual(joined.result, receipt.result.result);
      assert.deepEqual(f.store.getTask(f.chief.id), f.chief);
      assert.deepEqual(f.store.getRolePolicy(), before.policy);
      assert.deepEqual(JSON.parse(f.snapshot().profile).roles, []);
    });

  for (const origin of ['CLI', 'MCP']) {
    test(origin + ' role join replays through the other transport despite historical empty policy and changed ownership: ' + era,
      { timeout: 20_000 }, async t => {
        const f = durableFixture(t), task = f.create(), session = await connect(f, era);
        const input = { requestId: '  join-' + origin + '-' + era + '-key-ø-😀  ' };
        const original = originalRequest(f.profile, 'claim', task.id, JOIN_INPUT, context(B, task, input.requestId));
        const first = origin === 'CLI' ? await f.cli(input) : await session.call(input);
        assert.equal(first.ok, true, JSON.stringify(first));
        const receipt = f.store.getRequest(input.requestId), joined = f.store.getTask(task.id);
        assert.equal(first.requestId, input.requestId);
        assert.equal(receipt.result.requestId, input.requestId);
        assert.equal(receipt.operation, 'claim');
        assertNativeIntent(receipt, original);
        const transferred = setupTask(f.store, f.store.reassignTask(task.id, {
          to: C, reason: 'A real later handoff changes the current assignment.',
        }, context(A, joined)));
        f.update({ remove: [CHIEF.id, WORK.id] }, { legacy: true });
        f.configure({ roles: [CHIEF, WORK], policy: { allowExpiredAssignmentTakeover: false } });
        assert.equal(f.store.getRolePolicy().header.roleCount, 0);
        const before = f.snapshot();
        f.trace.length = 0;
        const replay = origin === 'CLI' ? await session.call(input) : await f.cli(input);
        assert.equal(replay.ok, true, JSON.stringify(replay));
        assert.equal(replay.replayed, true);
        assert.equal(replay.taskId, task.id);
        assert.equal(replay.revision, receipt.result.revision);
        assert.equal(replay.result.assignmentId, receipt.result.result.assignmentId);
        assert.deepEqual(replay.result, receipt.result.result);
        assert.equal(Object.hasOwn(replay, 'selection'), false);
        assert.equal(f.trace.includes('getRoleContext'), false, 'Replay must precede current selection.');
        assert.deepEqual(f.store.getTask(task.id), transferred);
        assert.deepEqual(f.store.getRequest(input.requestId), receipt);
        assert.deepEqual(f.snapshot(), before);

        for (const patch of [
          { expectedRevision: original.expectedRevision + 1 },
          { assignmentId: randomUUID() },
          { assignmentGeneration: original.assignmentGeneration + 1 },
        ]) {
          f.trace.length = 0;
          await refused(f, session, { ...input, ...patch }, 'REQUEST_ID_CONFLICT');
          assert.equal(f.trace.includes('getRoleContext'), false);
        }
        const otherActor = await connect(f, era, C);
        f.trace.length = 0;
        await refused(f, otherActor, input, 'REQUEST_ID_CONFLICT');
        assert.equal(f.trace.includes('getRoleContext'), false);
        await refused(f, session, { requestId: randomUUID() }, 'ROLE_NOT_CONFIGURED');
        assert.deepEqual(f.snapshot(), before, 'Known-empty policy must not use the nonempty profile fallback.');
      });
  }

  test('MCP role join refuses an ordinary claim receipt with the same request ID: ' + era,
    { timeout: 20_000 }, async t => {
      const f = fixture(t), task = f.create(), requestId = randomUUID();
      const originalContext = context(B, task, requestId);
      const original = originalRequest(f.profile, 'claim', task.id, {}, originalContext);
      f.store.claimTask(task.id, {}, originalContext);
      const receipt = f.store.getRequest(requestId), session = await connect(f, era);
      assertNativeIntent(receipt, original);
      assert.deepEqual(original.input, {});
      f.trace.length = 0;
      await refused(f, session, { requestId }, 'REQUEST_ID_REUSED');
      assert.deepEqual(f.trace, [], 'A different origin must not be selected or dispatched again.');
      assert.deepEqual(f.store.getRequest(requestId), receipt);
    });

  test('MCP role join preserves native refusals for each independently supplied stale fence: ' + era,
    { timeout: 20_000 }, async t => {
      const f = fixture(t), task = f.create(), session = await connect(f, era);
      for (const [patch, code] of [
        [{ expectedRevision: task.revision + 1 }, 'REVISION_CONFLICT'],
        [{ assignmentId: randomUUID() }, 'STALE_ASSIGNMENT'],
        [{ assignmentGeneration: task.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT'],
      ]) await refused(f, session, { requestId: randomUUID(), ...patch }, code);
      assert.equal(f.store.getTask(task.id).assignment, null);
    });

  test('MCP role join rejects overrides and malformed input before opening the Store: ' + era,
    { timeout: 20_000 }, async t => {
      const f = fixture(t);
      f.create();
      const session = await connect(f, era), before = f.snapshot(), opens = f.opens();
      const inputs = [
        {}, { requestId: '' }, { requestId: randomUUID(), expectedRevision: 0 },
        { requestId: randomUUID(), assignmentId: 7 },
        { requestId: randomUUID(), assignmentGeneration: -1 },
        ...[
          { role: WORK.id }, { taskId: 'override-task' }, { projectId: 'other-project' },
          { actor: C }, { runId: 'new-operation' },
        ].map(patch => ({ requestId: randomUUID(), ...patch })),
      ];
      for (const input of inputs) {
        const result = await session.call(input);
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.error?.code, 'TASK_OPERATION_INPUT_INVALID', JSON.stringify(result));
        assert.deepEqual(f.snapshot(), before);
        assert.equal(f.opens(), opens);
        if (typeof input.requestId === 'string' && input.requestId.trim()) {
          assert.equal(f.store.getRequest(input.requestId), null);
        }
      }
    });

  test('MCP role join records no receipt for no work and can later use that request ID: ' + era,
    { timeout: 20_000 }, async t => {
      const f = fixture(t), session = await connect(f, era), input = { requestId: randomUUID() };
      const before = f.snapshot(), empty = await session.call(input);
      assert.equal(empty.ok, true, JSON.stringify(empty));
      assert.equal(empty.task, null);
      assert.equal(empty.requestRecorded, false);
      assert.equal(f.store.getRequest(input.requestId), null);
      assert.deepEqual(f.snapshot(), before);
      const task = f.create();
      const original = originalRequest(f.profile, 'claim', task.id, JOIN_INPUT, context(B, task, input.requestId));
      const joined = await session.call(input);
      assert.equal(joined.ok, true, JSON.stringify(joined));
      assert.equal(joined.replayed, false);
      assert.equal(joined.taskId, task.id);
      const receipt = f.store.getRequest(input.requestId);
      assert.equal(receipt.result.target.id, task.id);
      assertNativeIntent(receipt, original);
    });

  test('MCP role join continues own null and removed-role work without restarting retained operations: ' + era,
    { timeout: 20_000 }, async t => {
      const f = fixture(t, [WORK, { id: 'removed-role', capacity: 1 }]);
      const cases = [null, 'removed-role'].map((role, index) => {
        const actor = index === 0 ? B : C;
        let task = f.create({ role, priority: 4 });
        task = setupTask(f.store, f.store.claimTask(task.id, {}, context(actor, task)));
        // Synthetic domain link through the existing public API; no process is launched or claimed observed.
        task = setupTask(f.store, f.store.waitTask(task.id, {
          run: { runId: 'retained-join-operation-' + index, instance: {
            runnerKind: 'fixture', runnerId: 'join-fixture', processId: null, startFingerprint: null,
          } },
          nextAction: 'Inspect the retained operation without starting another.', release: false,
        }, context(actor, task)));
        return { actor, task, role };
      });
      const pending = f.create({ priority: 0 });
      f.configure({ roles: [WORK] });
      for (const [index, item] of cases.entries()) {
        const session = await connect(f, era, item.actor);
        const input = { requestId: randomUUID(), ...(index === 0
          ? { assignmentId: item.task.assignment.id }
          : { assignmentGeneration: item.task.assignmentGeneration }) };
        const original = originalRequest(f.profile, 'claim', item.task.id, JOIN_INPUT,
          context(item.actor, item.task, input.requestId));
        const joined = await session.call(input);
        assert.equal(joined.ok, true, JSON.stringify(joined));
        assert.equal(joined.taskId, item.task.id);
        assert.equal(joined.selection.action, 'continue');
        assert.equal(joined.selection.roleId, item.role);
        const actual = f.store.getTask(item.task.id), receipt = f.store.getRequest(input.requestId);
        assert.deepEqual(actual.assignment, item.task.assignment);
        assert.deepEqual(actual.run, item.task.run);
        assert.deepEqual(actual.runHistory, item.task.runHistory);
        assert.equal(actual.assignmentGeneration, item.task.assignmentGeneration);
        assert.equal(actual.role, item.role);
        assertNativeIntent(receipt, original);
        assert.equal(receipt.result.result.continued, true);
        assert.deepEqual(joined.result, receipt.result.result);
        assert.deepEqual(f.store.getTask(pending.id), pending);
      }
    });

  test('MCP role join respects occupied capacity and uses the observed expired takeover fence: ' + era,
    { timeout: 20_000 }, async t => {
      const f = fixture(t);
      let held = f.create({ priority: 0, nextAction: 'Inspect the retained task before continuing.' });
      held = setupTask(f.store, f.store.claimTask(held.id, {}, context(A, held)));
      const pending = f.create({ priority: 4 }), session = await connect(f, era);
      const busyInput = { requestId: randomUUID() }, before = f.snapshot();
      const busy = await session.call(busyInput);
      assert.equal(busy.ok, true, JSON.stringify(busy));
      assert.equal(busy.task, null);
      assert.equal(busy.requestRecorded, false);
      assert.equal(f.store.getRequest(busyInput.requestId), null);
      assert.deepEqual(f.snapshot(), before);

      f.advance(60_001);
      f.configure({ policy: { allowExpiredAssignmentTakeover: true } });
      const input = { requestId: randomUUID(), assignmentGeneration: held.assignmentGeneration };
      f.trace.length = 0;
      const joined = await session.call(input);
      assert.equal(joined.ok, true, JSON.stringify(joined));
      assert.equal(joined.selection.action, 'takeover');
      const actual = f.store.getTask(held.id), receipt = f.store.getRequest(input.requestId);
      assert.equal(actual.assignment.holder.sessionUuid, B.sessionUuid);
      assert.notEqual(actual.assignment.id, held.assignment.id);
      assert.equal(actual.assignmentGeneration, held.assignmentGeneration + 1);
      assert.equal(actual.nextAction, held.nextAction);
      assert.deepEqual(actual.run, held.run);
      assert.deepEqual(actual.runHistory, held.runHistory);
      assert.equal(receipt.operation, 'takeover');
      const dispatched = f.dispatches.at(-1);
      assert.equal(dispatched.operation, 'takeover');
      assert.equal(dispatched.taskId, held.id);
      assert.equal(dispatched.context.expectedRevision, held.revision);
      assert.equal(dispatched.context.assignmentId, held.assignment.id);
      assert.equal(dispatched.context.assignmentGeneration, held.assignmentGeneration);
      assert.equal(dispatched.input.nextAction, held.nextAction);
      assert.deepEqual(dispatched.input.selection, { kind: 'role-join-v1' });
      assertNativeIntent(receipt, originalRequest(f.profile, 'takeover', held.id,
        dispatched.input, dispatched.context));
      assert.deepEqual(f.trace.filter(name => name.endsWith('Task')), ['takeoverTask']);
      assert.deepEqual(f.store.getTask(pending.id), pending);

      f.configure({ roles: [], policy: { allowExpiredAssignmentTakeover: false } });
      const retained = f.snapshot();
      f.trace.length = 0;
      const replay = await session.call(input);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.result.assignmentId, receipt.result.result.assignmentId);
      assert.equal(replay.result.assignmentId, actual.assignment.id);
      assert.equal(f.trace.includes('getRoleContext'), false);
      assert.deepEqual(f.store.getRequest(input.requestId), receipt);
      assert.deepEqual(f.snapshot(), retained);
    });
}

for (const era of ['legacy', 'modern']) {
  test('MCP role join selects the critical profile-only role beyond the first thousand definitions: ' + era,
    { timeout: 20_000 }, async t => {
      const roles = Array.from({ length: 1001 }, (_, index) => ({
        id: 'r' + String(index).padStart(4, '0'),
        criticality: index === 1000 ? 'critical' : 'normal', capacity: 1,
      }));
      const f = fixture(t, roles);
      const competing = f.create({ role: roles[0].id, priority: 0 });
      const selected = f.create({ role: roles[1000].id, priority: 4 });
      assert.equal(f.store.getRolePolicy().header, null, 'This catalogue exists only in the profile.');
      const before = f.snapshot(), input = { requestId: randomUUID() };
      const original = originalRequest(f.profile, 'claim', selected.id, JOIN_INPUT, context(B, selected, input.requestId));
      assert.equal(JSON.parse(before.profile).roles.length, 1001);
      assert.ok(Buffer.byteLength(before.profile, 'utf8') <= 65536, 'The complete fixture remains a valid bounded profile.');
      const session = await connect(f, era);
      f.trace.length = 0;
      const joined = await session.call(input);
      assert.equal(joined.ok, true, JSON.stringify(joined));
      assert.equal(joined.committed, true);
      assert.equal(joined.replayed, false);
      assert.equal(joined.taskId, selected.id);
      assert.equal(joined.selection.roleId, roles[1000].id);
      assert.equal(joined.selection.criticality, 'critical');
      assert.equal(joined.selection.action, 'claim');
      const actual = f.store.getTask(selected.id), receipt = f.store.getRequest(input.requestId);
      assert.equal(actual.assignment.holder.sessionUuid, B.sessionUuid);
      assert.equal(actual.assignmentGeneration, selected.assignmentGeneration + 1);
      assert.equal(actual.role, roles[1000].id);
      assert.equal(receipt.operation, 'claim');
      assertNativeIntent(receipt, original);
      assert.equal(receipt.result.target.id, selected.id);
      assert.equal(original.expectedRevision, selected.revision);
      assert.equal(original.assignmentId, null);
      assert.equal(original.assignmentGeneration, selected.assignmentGeneration);
      assert.equal(receipt.result.result.assignmentId, actual.assignment.id);
      assert.deepEqual(joined.result, receipt.result.result);
      assert.equal(joined.eventSeq, receipt.result.eventSeq);
      assert.deepEqual(f.store.getTask(competing.id), competing);
      assert.equal(f.snapshot().events.length, before.events.length + 1);
      assert.deepEqual(f.store.getRolePolicy(), before.policy);
      assert.equal(f.snapshot().profile, before.profile);
      assert.deepEqual(f.trace, ['getRoleContext', 'claimTask']);
    });

  test('MCP role join keeps a smaller durable catalogue and historical empty policy authoritative over 1001 stale profile roles: ' + era,
    { timeout: 20_000 }, async t => {
      const staleRoles = Array.from({ length: 1001 }, (_, index) => ({
        id: 's' + String(index).padStart(4, '0'),
        criticality: 'critical', capacity: 1,
      }));
      const f = fixture(t, [CHIEF, staleRoles[1000]]);
      const chiefTask = f.create({ role: CHIEF.id });
      const chief = setupTask(f.store, f.store.claimTask(chiefTask.id, {}, context(A, chiefTask)));
      const durable = { id: 'small-durable-role', criticality: 'normal', capacity: 1 };
      const stale = f.create({ role: staleRoles[1000].id, priority: 0 });
      f.update({ upsert: [CHIEF, durable] });
      f.configure({ roles: staleRoles });
      const selected = f.create({ role: durable.id, priority: 4 });
      const before = f.snapshot(), input = { requestId: randomUUID() };
      const original = originalRequest(f.profile, 'claim', selected.id, JOIN_INPUT, context(B, selected, input.requestId));
      assert.equal(before.policy.roles.length, 2);
      assert.equal(before.policy.roles.some(role => role.id === durable.id), true);
      assert.equal(JSON.parse(before.profile).roles.length, 1001);
      assert.ok(Buffer.byteLength(before.profile, 'utf8') <= 65536, 'The complete fixture remains a valid bounded profile.');
      assert.equal(JSON.parse(before.profile).roles.some(role => role.id === durable.id), false);
      const session = await connect(f, era);
      f.trace.length = 0;
      const joined = await session.call(input);
      assert.equal(joined.ok, true, JSON.stringify(joined));
      assert.equal(joined.committed, true);
      assert.equal(joined.replayed, false);
      assert.equal(joined.taskId, selected.id);
      assert.equal(joined.selection.roleId, durable.id);
      assert.equal(joined.selection.criticality, durable.criticality);
      assert.equal(joined.selection.action, 'claim');
      const actual = f.store.getTask(selected.id), receipt = f.store.getRequest(input.requestId);
      assert.equal(actual.assignment.holder.sessionUuid, B.sessionUuid);
      assert.equal(actual.assignmentGeneration, selected.assignmentGeneration + 1);
      assertNativeIntent(receipt, original);
      assert.equal(receipt.result.target.id, selected.id);
      assert.equal(receipt.result.result.assignmentId, actual.assignment.id);
      assert.deepEqual(joined.result, receipt.result.result);
      assert.equal(joined.eventSeq, receipt.result.eventSeq);
      assert.deepEqual(f.store.getTask(stale.id), stale);
      assert.deepEqual(f.store.getTask(chief.id), chief);
      assert.deepEqual(f.store.getRolePolicy(), before.policy);
      assert.equal(f.snapshot().profile, before.profile);
      assert.equal(f.snapshot().events.length, before.events.length + 1);
      assert.deepEqual(f.trace, ['getRoleContext', 'claimTask']);

      f.update({ remove: [CHIEF.id, durable.id] }, { legacy: true });
      const retired = f.store.getRolePolicy();
      assert.notEqual(retired.header, null);
      assert.equal(retired.header.roleCount, 0);
      assert.deepEqual(retired.roles, []);
      const emptyInput = { requestId: randomUUID() };
      f.trace.length = 0;
      await refused(f, session, emptyInput, 'ROLE_NOT_CONFIGURED');
      assert.equal(f.store.getRequest(emptyInput.requestId), null);
      assert.deepEqual(f.store.getTask(selected.id), actual, 'Owned work must not revive the retired catalogue.');
      assert.deepEqual(f.store.getTask(stale.id), stale);
      assert.deepEqual(f.store.getTask(chief.id), chief);
      assert.deepEqual(f.store.getRequest(input.requestId), receipt);
      assert.deepEqual(f.store.getRolePolicy(), retired);
      assert.equal(f.snapshot().profile, before.profile);
      assert.deepEqual(f.trace, ['getRoleContext']);
    });
}

for (const [label, requestId] of [
  ['padded Unicode', '  role-key-ø-😀  '],
  ['129 ASCII units', 'r'.repeat(129)],
  ['200 UTF-16 astral units', '😀'.repeat(100)],
  ['200 escaped UTF-16 units', 'r' + '\u0000'.repeat(199)],
]) {
  test('CLI role join preserves the native request key: ' + label, async t => {
    const f = fixture(t), task = f.create();
    const original = originalRequest(f.profile, 'claim', task.id, JOIN_INPUT, context(B, task, requestId));
    const first = await f.cli({ requestId });
    assert.equal(first.exitCode, 0, JSON.stringify(first));
    assert.equal(first.requestId, requestId);
    const receipt = f.store.getRequest(requestId);
    assert.equal(receipt.result.requestId, requestId);
    assertNativeIntent(receipt, original);
    const before = f.snapshot();
    const replay = await f.cli({ requestId });
    assert.equal(replay.exitCode, 0, JSON.stringify(replay));
    assert.equal(replay.requestId, requestId);
    assert.equal(replay.replayed, true);
    assert.equal(replay.eventSeq, receipt.result.eventSeq);
    assert.deepEqual(f.store.getRequest(requestId), receipt);
    assert.deepEqual(f.snapshot(), before);
  });
}

test('CLI role join rejects invalid supplied request keys before opening Store', async t => {
  const f = fixture(t);
  f.create();
  const before = f.snapshot(), opens = f.opens();
  for (const requestId of ['', ' \t ', 'r'.repeat(201), '😀'.repeat(100) + 'x']) {
    const result = await f.cli({ requestId });
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.equal(result.error.code, 'ARGUMENT_INVALID');
    assert.equal(f.opens(), opens);
  }
  assert.deepEqual(f.dispatches, []);
  assert.deepEqual(f.snapshot(), before);
});

for (const operation of ['claim', 'takeover']) {
  test('CLI role join refuses oversized selected identities before native ' + operation, async t => {
    const f = fixture(t);
    let task = f.create({ id: 't' + '\u0000'.repeat(199), nextAction: 'Inspect the retained work.' });
    if (operation === 'takeover') {
      task = setupTask(f.store, f.store.claimTask(task.id, {}, context(A, task)));
      f.advance(60_001);
      f.configure({ policy: { allowExpiredAssignmentTakeover: true } });
    }
    const requestId = 'r' + '\u0000'.repeat(199), before = f.snapshot();
    const result = await f.cli({ requestId });
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.equal(result.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
    assert.equal(result.requestId, requestId);
    assert.equal(result.dispatched === true, false);
    assert.equal(f.trace.includes('getRoleContext'), true, 'The guard follows actual task selection.');
    assert.deepEqual(f.dispatches, []);
    assert.equal(f.store.getRequest(requestId), null);
    assert.deepEqual(f.snapshot(), before);
  });
}

test('CLI role join keeps an unrecorded long key available after no work', async t => {
  const f = fixture(t), requestId = 'r' + '\u0000'.repeat(199), before = f.snapshot();
  const empty = await f.cli({ requestId });
  assert.equal(empty.exitCode, 0, JSON.stringify(empty));
  assert.equal(empty.requestId, requestId);
  assert.equal(empty.requestRecorded, false);
  assert.equal(empty.task, null);
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(f.dispatches, []);
  assert.deepEqual(f.snapshot(), before);
  const task = f.create();
  const joined = await f.cli({ requestId });
  assert.equal(joined.exitCode, 0, JSON.stringify(joined));
  assert.equal(joined.requestId, requestId);
  assert.equal(f.store.getRequest(requestId).result.target.id, task.id);
});

test('CLI role join retains a generated missing key and its exact repeat', async t => {
  const f = fixture(t), task = f.create();
  const result = await runCLI(['role', 'join'], {
    cwd: f.root, env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name }, openStore: f.open,
  });
  assert.equal(result.exitCode, 0, result.output);
  const first = JSON.parse(result.output), requestId = first.requestId;
  assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const receipt = f.store.getRequest(requestId), before = f.snapshot();
  assert.equal(receipt.result.target.id, task.id);
  const replay = await f.cli({ requestId });
  assert.equal(replay.exitCode, 0, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.requestId, requestId);
  assert.equal(replay.eventSeq, receipt.result.eventSeq);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  assert.deepEqual(f.snapshot(), before);
});
