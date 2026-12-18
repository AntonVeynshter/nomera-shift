import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const TOOL = 'shift_tasks_bind_resource';
const ACTOR = { sessionUuid: 'ad010001-1111-4111-8111-111111111111', name: 'Resource binding owner' };
const OTHER = { sessionUuid: 'ad010002-2222-4222-8222-222222222222', name: 'Unrelated caller' };

function readAfter(store, receipt) {
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

for (const era of ['legacy', 'modern']) test(
  'MCP bind-resource preserves SQLite ownership, replay and refusals: ' + era,
  { timeout: 15000 }, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-bind-mcp-')));
    const profile = initializeProject(root, { id: 'bind-resource-mcp' });
    let clock = Date.now();
    const store = openStore({ ...taskStoreOptions(profile), initialize: true, now: () => clock });
    const sessions = [];
    t.after(async () => {
      const closed = await Promise.allSettled(sessions.flatMap(({ client, serving }) => [
        client.close(), serving.close(),
      ]));
      try { store.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      for (const result of closed) assert.equal(result.status, 'fulfilled', String(result.reason));
    });

    const created = readAfter(store, store.createTask({
      id: 'bind-mcp-' + era, title: 'Bind one actual resource',
      acceptance: 'Inspect the saved resource and retained assignment.',
    }, { actor: ACTOR, requestId: randomUUID() }));
    const assigned = readAfter(store, store.claimTask(created.id, {}, {
      actor: ACTOR, requestId: randomUUID(), expectedRevision: created.revision,
      assignmentId: created.assignment?.id ?? null,
      assignmentGeneration: created.assignmentGeneration,
    }));
    const events = () => store.events({ taskId: assigned.id, limit: 1000 }).items;
    const beforeBinding = events();

    for (const server of [
      createCallerBoundServer({
        projectPath: root, actor: ACTOR,
        env: { NOMERA_SHIFT_SESSION_ID: OTHER.sessionUuid, NOMERA_SHIFT_AGENT: OTHER.name },
        taskStore: options => openStore({ ...options, now: () => clock }),
      }),
      createReadOnlyServer({ projectPath: root, env: {} }),
    ]) {
      const [wire, serverWire] = InMemoryTransport.createLinkedPair();
      const frames = [];
      const send = serverWire.send.bind(serverWire);
      serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
      const client = new Client({ name: 'bind-resource-mcp-test', version: '1' }, {
        capabilities: {},
        ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
      });
      const serving = await serveStdio(() => server, { transport: serverWire });
      sessions.push({ client, serving, frames });
      await client.connect(wire);
      assert.equal(client.getProtocolEra(), era);
    }
    const [bound, readonly] = sessions;
    for (const session of sessions) {
      const tools = [];
      let cursor;
      do {
        const page = await session.client.listTools(cursor === undefined ? {} : { cursor });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      const definition = tools.find(item => item.name === TOOL);
      if (session === bound) {
        assert.ok(definition, 'the caller-bound catalogue must expose resource binding');
        assert.equal(definition.annotations.readOnlyHint, false);
        assert.equal(definition.inputSchema.additionalProperties, false);
      } else assert.equal(definition, undefined, 'read-only discovery must not expose binding');
    }
    const call = async (session, input) => {
      await session.client.callTool({ name: TOOL, arguments: input });
      const frame = session.frames.findLast(value => value.result?.content);
      assert.ok(frame?.result?.content);
      assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048);
      return JSON.parse(frame.result.content[0].text);
    };
    const input = {
      taskId: assigned.id, requestId: randomUUID(), expectedRevision: assigned.revision,
      assignmentId: assigned.assignment.id, assignmentGeneration: assigned.assignmentGeneration,
      resource: 'fixture:bound-' + era,
    };
    const readOnlyInput = { ...input, requestId: randomUUID() };
    assert.equal((await call(readonly, readOnlyInput)).error.code, 'MCP_TOOL_NOT_FOUND');
    assert.equal(store.getRequest(readOnlyInput.requestId), null);
    assert.deepEqual(store.getTask(assigned.id), assigned);
    assert.deepEqual(events(), beforeBinding);

    const result = await call(bound, input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.replayed, false);
    const boundTask = store.getTask(assigned.id);
    const receipt = store.getRequest(input.requestId);
    assert.ok(receipt);
    assert.equal(result.eventSeq, receipt.result.eventSeq);
    assert.equal(result.requestId, input.requestId);
    assert.equal(boundTask.revision, assigned.revision + 1);
    assert.equal(boundTask.resource, input.resource);
    assert.equal(boundTask.state, assigned.state);
    assert.deepEqual(boundTask.assignment, assigned.assignment, 'binding must not replace or renew the lease');
    assert.equal(boundTask.assignmentGeneration, assigned.assignmentGeneration);
    const intent = { projectId: 'bind-resource-mcp', operation: 'bind_resource', targetId: input.taskId,
      actor: { ...ACTOR, role: null }, expectedRevision: input.expectedRevision,
      assignmentId: input.assignmentId, assignmentGeneration: input.assignmentGeneration,
      input: { resource: input.resource } };
    assert.equal(receipt.result.digest, createHash('sha256').update(canonicalJSON(intent)).digest('hex'));
    assert.equal(receipt.result.operation, 'bind_resource');
    assert.equal(receipt.result.actorId, ACTOR.sessionUuid);
    assert.equal(receipt.result.target.id, input.taskId);
    assert.equal(receipt.result.revision, boundTask.revision);
    const afterBinding = events();
    assert.equal(afterBinding.length, beforeBinding.length + 1);
    assert.equal(afterBinding.at(-1).action, 'bind_resource');

    const conflict = await call(bound, { ...input, resource: 'fixture:different-intent' });
    assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
    assert.deepEqual(store.getRequest(input.requestId), receipt);
    assert.deepEqual(store.getTask(assigned.id), boundTask);
    assert.deepEqual(events(), afterBinding);

    const fresh = { ...input, expectedRevision: boundTask.revision };
    const noGeneration = { ...fresh, requestId: randomUUID() };
    delete noGeneration.assignmentGeneration;
    for (const [refused, code] of [
      [{ ...fresh, requestId: randomUUID(), expectedRevision: assigned.revision }, 'REVISION_CONFLICT'],
      [{ ...fresh, requestId: randomUUID(), assignmentId: randomUUID() }, 'STALE_ASSIGNMENT'],
      [{ ...fresh, requestId: randomUUID(), assignmentGeneration: assigned.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT'],
      [noGeneration, 'INVALID_INPUT'],
      [{ ...fresh, requestId: randomUUID() }, 'RESOURCE_ALREADY_BOUND'],
    ]) {
      const reply = await call(bound, refused);
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.equal(reply.error.code, code);
      assert.equal(store.getRequest(refused.requestId), null);
      assert.deepEqual(store.getTask(assigned.id), boundTask);
      assert.deepEqual(events(), afterBinding);
    }

    for (const extra of [
      { actor: OTHER }, { project: root },
      { resource: '' }, { resource: 'not portable' }, { resource: '../other' },
      { resource: 'x'.repeat(129) }, { resource: 'valid\n' }, { resource: 17 },
    ]) {
      const refused = { ...fresh, requestId: randomUUID(), ...extra };
      const reply = await call(bound, refused);
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.equal(reply.error.code, 'TASK_OPERATION_INPUT_INVALID');
      assert.equal(store.getRequest(refused.requestId), null);
      assert.deepEqual(store.getTask(assigned.id), boundTask);
      assert.deepEqual(events(), afterBinding);
    }

    const later = readAfter(store, store.commentTask(assigned.id, { text: 'A later real mutation.', kind: 'note' }, {
      actor: ACTOR, requestId: randomUUID(), expectedRevision: boundTask.revision,
    }));
    assert.equal(later.revision, boundTask.revision + 1);
    const beforeReplay = events();
    clock = Date.parse(later.assignment.expiresAt) + 1;
    assert.ok(clock > Date.parse(later.assignment.expiresAt));
    const replay = await call(bound, input);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.requestId, input.requestId);
    assert.equal(replay.eventSeq, receipt.result.eventSeq);
    assert.equal(replay.revision, boundTask.revision);
    assert.deepEqual(store.getRequest(input.requestId), receipt);
    assert.deepEqual(store.getTask(assigned.id), later);
    assert.deepEqual(events(), beforeReplay);
  });
