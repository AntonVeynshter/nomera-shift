import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const TOOL = 'shift_tasks_claim';
const NOW = 2000000000000;
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Claim caller A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Claim caller B' };
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });
const operand = (task, fields = {}) => ({
  taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration, ...fields,
});

function readAfter(store, receipt) {
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function assertClaim(receipt, task, input) {
  // A short receipt binds the exact original input, including an omitted prepare.
  const intent = { projectId: 'claim-mcp', operation: 'claim', targetId: task.id,
    actor: { ...A, role: null }, expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration, input };
  assert.equal(receipt.result.digest, createHash('sha256').update(canonicalJSON(intent)).digest('hex'));
  assert.equal(receipt.result.target.id, task.id);
  assert.equal(receipt.result.actorId, A.sessionUuid);
}

function fixture(t, roles = [{ id: 'configured-role', capacity: 2 }]) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-claim-mcp-')));
  const profile = initializeProject(root, { id: 'claim-mcp' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configure = patch => {
    const current = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    fs.writeFileSync(profileFile, JSON.stringify({
      ...current, ...patch, policy: { ...current.policy, ...(patch.policy ?? {}) },
    }) + '\n');
  };
  configure({ roles });
  const open = options => openStore({ ...options, now: () => NOW });
  // This trusted handle creates fixture tasks only; MCP receives its actual profile grants.
  const store = open({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  const cleanup = [], ids = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      try { store.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  });
  const create = (input = {}) => {
    const task = readAfter(store, store.createTask({
      id: randomUUID(), title: 'Claim existing fixture work',
      acceptance: 'Keep the real assignment, criterion and operation history.', ...input,
    }, context(A)));
    ids.push(task.id);
    return task;
  };
  const snapshot = () => ({ tasks: ids.map(id => store.getTask(id)),
    events: store.events({ limit: 1000 }).items });
  return { root, store, open, cleanup, configure, create, snapshot };
}

async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Claim MCP fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}

async function connect(f, era, actor = A, taskStore = f.open) {
  const server = createCallerBoundServer({
    projectPath: f.root, actor,
    env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name }, taskStore,
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [];
  const reply = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'claim-test', version: '1' }, {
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
      const firstFrame = frames.length;
      await bounded(client.callTool({ name: TOOL, arguments: input }));
      const frame = frames.slice(firstFrame).findLast(value => value.result?.content);
      assert.ok(frame?.result?.content);
      assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
      const result = JSON.parse(frame.result.content[0].text);
      assert.equal(frame.result.isError === true, result.ok === false);
      return result;
    },
  };
}

async function refused(f, session, input, code) {
  const before = f.snapshot();
  const result = await session.call(input);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, code, JSON.stringify(result));
  assert.deepEqual(f.snapshot(), before, code + ' must not change any task or event.');
  assert.equal(f.store.getRequest(input.requestId), null, code + ' must not publish a success receipt.');
}

for (const era of ['legacy', 'modern']) {
  test('MCP claim binds the caller and replays real assignments after catalogue changes: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      const roleless = f.create();
      const named = f.create({ role: 'configured-role' });
      const pending = f.create({ role: 'configured-role' });
      const actor = { ...A };
      const session = await connect(f, era, actor);
      actor.sessionUuid = B.sessionUuid;
      const beforeDiscovery = f.snapshot();
      const tools = [];
      let cursor;
      do {
        const page = await bounded(session.client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools);
        assert.ok(bytes(session.frames.at(-1)) <= 65536);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      const definition = tools.find(value => value.name === TOOL);
      assert.ok(definition);
      assert.equal(definition.annotations.readOnlyHint, false);
      assert.equal(definition.inputSchema.additionalProperties, false);
      assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(),
        ['assignmentGeneration', 'assignmentId', 'expectedPolicyRevision', 'expectedRevision',
          'ownerProof', 'prepare', 'requestId', 'taskId']);
      assert.equal(definition.inputSchema.required.includes('ownerProof'), false);
      assert.equal(definition.inputSchema.required.includes('expectedPolicyRevision'), false);
      assert.equal(definition.inputSchema.properties.ownerProof.type, 'object');
      assert.equal(definition.inputSchema.properties.ownerProof.additionalProperties, true);
      assert.deepEqual(definition.inputSchema.properties.expectedPolicyRevision.anyOf, [
        { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { type: 'null' },
      ]);
      assert.deepEqual([...definition.inputSchema.required].sort(),
        ['assignmentId', 'expectedRevision', 'requestId', 'taskId']);
      assert.equal(definition.inputSchema.properties.prepare.type, 'boolean');
      assert.deepEqual(f.snapshot(), beforeDiscovery);

      const completed = [];
      for (const [task, fields] of [[roleless, { prepare: false }], [named, {}]]) {
        const input = operand(task, fields), before = f.snapshot();
        const result = await session.call(input);
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.committed, true);
        assert.equal(result.replayed, false);
        const current = f.store.getTask(task.id);
        assert.equal(current.state, 'in_progress');
        assert.equal(current.revision, task.revision + 1);
        assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
        assert.equal(current.assignment.generation, current.assignmentGeneration);
        assert.equal(current.assignment.holder.sessionUuid, A.sessionUuid);
        assert.ok(current.assignment.id.length > 0);
        assert.equal(Date.parse(current.assignment.claimedAt), NOW);
        assert.ok(Date.parse(current.assignment.expiresAt) > NOW);
        assert.notEqual(current.assignment.preparation, true);
        assert.equal(current.role, task.role);
        assert.deepEqual(current.acceptance, task.acceptance);
        assert.equal(current.run, null);
        assert.deepEqual(current.runHistory, []);
        const receipt = f.store.getRequest(input.requestId);
        assert.equal(receipt.operation, 'claim');
        assertClaim(receipt, task, fields);
        assert.equal(receipt.result.result.assignmentId, current.assignment.id);
        assert.equal(receipt.result.result.assignmentGeneration, current.assignmentGeneration);
        assert.equal(result.eventSeq, receipt.result.eventSeq);
        assert.equal(f.snapshot().events.length, before.events.length + 1);
        completed.push({ input, current, receipt });
      }
      f.configure({ roles: [{ id: 'replacement-role', capacity: 1 }] });
      const beforeReplay = f.snapshot();
      for (const { input, current, receipt } of completed) {
        const replay = await session.call(input);
        assert.equal(replay.ok, true, JSON.stringify(replay));
        assert.equal(replay.replayed, true);
        assert.equal(replay.eventSeq, receipt.result.eventSeq);
        assert.deepEqual(f.store.getTask(input.taskId).assignment, current.assignment);
        assert.deepEqual(f.store.getRequest(input.requestId), receipt);
      }
      assert.deepEqual(f.snapshot(), beforeReplay, 'Replay must not assign twice or renew a lease.');
      await refused(f, session, operand(pending), 'ROLE_NOT_FOUND');
    });

  test('MCP claim preserves role capacity, resource exclusion and observed fences: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t, [{ id: 'limited-role', capacity: 1 }]);
      const own = await connect(f, era);
      const other = await connect(f, era, B);
      const holder = f.create({ role: 'limited-role', resource: 'fixture:occupied' });
      const claimed = await own.call(operand(holder));
      assert.equal(claimed.ok, true, JSON.stringify(claimed));
      const capacity = f.create({ role: 'limited-role', resource: 'fixture:distinct' });
      const resource = f.create({ resource: 'fixture:occupied' });
      let stale = f.create();
      stale = readAfter(f.store, f.store.commentTask(stale.id, { text: 'Advance the real revision.', kind: 'note' },
        context(A, stale)));
      const missingGeneration = operand(stale);
      delete missingGeneration.assignmentGeneration;
      const cases = [
        [other, operand(capacity), 'ROLE_BUSY'],
        [other, operand(resource), 'RESOURCE_BUSY'],
        [own, { ...operand(stale), assignmentId: randomUUID() }, 'STALE_ASSIGNMENT'],
        [own, { ...operand(stale), assignmentGeneration: stale.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT'],
        [own, { ...operand(stale), expectedRevision: stale.revision - 1 }, 'REVISION_CONFLICT'],
        [own, missingGeneration, 'INVALID_INPUT'],
        [other, operand(f.store.getTask(holder.id)), 'ALREADY_ASSIGNED'],
      ];
      for (const [session, input, code] of cases) await refused(f, session, input, code);
    });

  test('MCP preparation claim preserves explicit grants, resource scope and existing domain fences: ' + era,
    { timeout: 15000 }, async t => {
      const role = 'scene-worker';
      const scoped = { id: role, capacity: 2, scope: 'resource', resource: 'fixture-scene:permitted' };
      const f = fixture(t, [scoped]);
      const prerequisite = f.create();
      const permitted = f.create({ role, resource: scoped.resource, dependencies: [prerequisite.id] });
      const mismatch = f.create({ role, resource: 'fixture-scene:different', dependencies: [prerequisite.id] });
      const session = await connect(f, era);
      await refused(f, session, operand(permitted), 'DEPENDENCY_BLOCKED');
      await refused(f, session, operand(permitted, { prepare: true }), 'NOT_AUTHORIZED');
      f.configure({ policy: { preparationClaimRoleIds: [role] } });
      await refused(f, session, operand(mismatch, { prepare: true }), 'NOT_AUTHORIZED');

      const input = operand(permitted, { prepare: true });
      const result = await session.call(input);
      assert.equal(result.ok, true, JSON.stringify(result));
      const current = f.store.getTask(permitted.id);
      assert.equal(current.state, 'in_progress');
      assert.equal(current.assignment.preparation, true);
      assert.equal(current.assignment.holder.sessionUuid, A.sessionUuid);
      assert.equal(current.assignmentGeneration, permitted.assignmentGeneration + 1);
      assert.deepEqual(current.dependencies, permitted.dependencies);
      assert.deepEqual(current.acceptance, permitted.acceptance);
      assert.equal(current.resource, permitted.resource);
      assert.equal(current.run, null);
      assert.deepEqual(current.runHistory, []);
      assert.deepEqual(f.store.getTask(prerequisite.id), prerequisite);
      const receipt = f.store.getRequest(input.requestId);
      assertClaim(receipt, permitted, { prepare: true });
      assert.equal(f.store.events({ taskId: permitted.id }).items.at(-1).details.preparation, true);

      f.configure({ roles: [{ ...scoped, resource: mismatch.resource }],
        policy: { preparationClaimRoleIds: [] } });
      const beforeReplay = f.snapshot();
      const replay = await session.call(input);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.deepEqual(f.snapshot(), beforeReplay);
      assert.deepEqual(f.store.getRequest(input.requestId), receipt);

      f.configure({ roles: [{ id: role, capacity: 2 }], policy: { preparationClaimRoleIds: [role] } });
      const unbound = f.create({ role });
      const occupied = f.create({ role, resource: permitted.resource, dependencies: [prerequisite.id] });
      await refused(f, session, operand(unbound, { prepare: true }), 'PREPARATION_NOT_AVAILABLE');
      await refused(f, session, operand(current, { prepare: true }), 'PREPARATION_NOT_AVAILABLE');
      await refused(f, session, operand(occupied, { prepare: true }), 'RESOURCE_BUSY');
    });

  test('MCP claim rejects closed input and caller substitution before opening SQLite: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), task = f.create();
      let storeOpens = 0;
      const session = await connect(f, era, A, options => { storeOpens++; return f.open(options); });
      const invalid = [
        { actor: B }, { project: f.root }, { env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid } },
        { directTaskClaim: false }, { continueExisting: true },
        { prepare: 'yes' }, { prepare: null }, { prepare: 1 },
        { assignmentId: 7 }, { assignmentGeneration: -1 }, { expectedRevision: 0 },
      ];
      for (const fields of invalid) {
        const input = operand(task, fields), before = f.snapshot();
        const result = await session.call(input);
        assert.equal(result.ok, false);
        assert.equal(result.error?.code, 'TASK_OPERATION_INPUT_INVALID', JSON.stringify(result));
        assert.equal(result.effect, 'absent');
        assert.equal(storeOpens, 0, 'Invalid transport input must not acquire task storage.');
        assert.deepEqual(f.snapshot(), before);
        assert.equal(f.store.getRequest(input.requestId), null);
      }
    });

  test('MCP claim retains an unknown outcome after a lost native acknowledgement and reconciles exact replay: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      const task = f.create({ id: 'lost acknowledgement task ' + randomUUID() });
      const input = operand(task, { requestId: ' lost acknowledgement request ' + randomUUID() + ' ' });
      const before = f.snapshot();
      const acquired = [], outcomes = [];
      let loseAcknowledgement = true, dispatches = 0;
      const session = await connect(f, era, A, options => {
        const native = f.open(options);
        const handle = { closeCalls: 0 };
        acquired.push(handle);
        return {
          ...native,
          claimTask(...args) {
            dispatches++;
            // The real SQLite mutation and receipt finish before this caller fault.
            // This saved value is test evidence only; MCP never receives it on the first call.
            const outcome = native.claimTask(...args);
            outcomes.push(structuredClone(outcome));
            if (loseAcknowledgement) {
              loseAcknowledgement = false;
              throw new Error('Lost acknowledgement after the native claim committed.');
            }
            return outcome;
          },
          close() { handle.closeCalls++; return native.close(); },
        };
      });
      assert.equal(acquired.length, 0);

      const unknown = await session.call(input);
      assert.equal(unknown.ok, false, JSON.stringify(unknown));
      assert.equal(unknown.error?.code, 'MCP_TASK_OPERATION_FAILED');
      assert.equal(unknown.dispatched, true);
      assert.equal(unknown.effect, 'unknown');
      assert.equal(unknown.requestId, input.requestId);
      assert.equal(unknown.taskId, input.taskId);
      for (const field of ['committed', 'replayed', 'eventSeq', 'receiptRef', 'task', 'result']) {
        assert.equal(Object.hasOwn(unknown, field), false,
          'An unreturned native outcome must not manufacture ' + field + '.');
      }
      assert.equal(dispatches, 1, 'MCP must not retry a possibly committed claim.');
      assert.deepEqual(acquired, [{ closeCalls: 1 }], 'The failed call closes its real Store exactly once.');
      assert.equal(outcomes.length, 1);
      assert.equal(outcomes[0].replayed, false);

      const receipt = f.store.getRequest(input.requestId);
      const current = f.store.getTask(task.id);
      const afterCommit = f.snapshot();
      assert.ok(receipt, 'The real native receipt exists despite the missing acknowledgement.');
      assert.equal(receipt.operation, 'claim');
      assertClaim(receipt, task, {});
      assert.deepEqual(outcomes[0].result, receipt.result);
      assert.equal(receipt.result.revision, current.revision);
      assert.equal(receipt.result.result.assignmentId, current.assignment.id);
      assert.equal(receipt.result.result.assignmentGeneration, current.assignmentGeneration);
      assert.equal(current.state, 'in_progress');
      assert.equal(current.revision, task.revision + 1);
      assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
      assert.equal(current.assignment.holder.sessionUuid, A.sessionUuid);
      assert.equal(afterCommit.events.length, before.events.length + 1);
      assert.deepEqual(afterCommit.events.slice(0, before.events.length), before.events);
      assert.equal(afterCommit.events.at(-1).seq, receipt.result.eventSeq);

      const replay = await session.call(input);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.committed, true);
      assert.equal(replay.replayed, true);
      assert.equal(replay.requestId, input.requestId);
      assert.equal(replay.taskId, input.taskId);
      assert.equal(replay.eventSeq, receipt.result.eventSeq);
      assert.equal(dispatches, 2, 'Only the explicit original-request replay invokes claim again.');
      assert.deepEqual(acquired, [{ closeCalls: 1 }, { closeCalls: 1 }],
        'Each request closes its own real Store exactly once.');
      assert.equal(outcomes.length, 2);
      assert.equal(outcomes[1].replayed, true);
      assert.deepEqual(outcomes[1].result, receipt.result);
      assert.deepEqual(f.store.getRequest(input.requestId), receipt);
      assert.deepEqual(f.store.getTask(task.id), current);
      assert.deepEqual(f.snapshot(), afterCommit, 'Exact replay adds no event, assignment or lease change.');
    });
}
