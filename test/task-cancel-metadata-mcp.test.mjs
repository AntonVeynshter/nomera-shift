import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer } from '../src/mcp-server.mjs';
import { openStore } from '../src/store.mjs';
import { snapshotSqliteAuthority, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const PROJECT = 'cancel-metadata-mcp-fixture';
const ROLE = 'cancel-metadata-role';
const RESOURCE = 'cancel-metadata-resource';
const PRIVATE = 'PRIVATE_CANCELLED_TASK_BODY_9371';
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

async function deadline(promise, milliseconds = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Cancellation metadata fixture timed out.')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cancel-metadata-mcp-')));
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Cancellation metadata fixture cleanup failed.');
  });
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(privateRoot);
  fs.writeFileSync(path.join(privateRoot, 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' }, artifactRoots: ['.'],
  }) + '\n', { flag: 'wx' });
  const dbPath = path.join(privateRoot, 'coordination.sqlite');
  const store = openStore({ adapter: 'sqlite', dbPath, projectId: PROJECT, initialize: true,
    now: () => 2000000000000, leaseMs: 60000,
    authorize: ({ action }) => action === 'cancel' ? true : undefined });
  cleanups.push(() => store.close());
  const actor = { sessionUuid: randomUUID(), name: 'Cancellation fixture holder' };
  return { root, dbPath, store, actor, cleanups };
}

// Match task-show-mcp's official transport path so both codecs are exercised.
async function connect(root, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'cancel-metadata-consumer', version: '1' }, options);
  let serving, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await deadline(client.close()); }
    finally {
      try { if (serving) await deadline(serving.close()); }
      finally {
        try { await wire.close(); }
        finally { await serverWire.close(); }
      }
    }
  };
  try {
    serving = await serveStdio(() => createReadOnlyServer({ projectPath: root, env: {} }),
      { transport: serverWire });
    await deadline(client.connect(wire));
    assert.equal(client.getProtocolEra(), era);
    if (era === 'modern') assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
    return { client, close };
  } catch (error) {
    try { await close(); } catch (cleanupError) { error.cleanupError = cleanupError; }
    throw error;
  }
}

async function showUnchanged(f, session, task, expected) {
  const before = snapshotSqliteAuthority(f.dbPath, PROJECT);
  const response = await withSqliteReadOnlySQL(() => deadline(session.client.callTool({
    name: 'shift_tasks_show', arguments: { taskId: task.id },
  })));
  assert.equal(response.isError ?? false, false);
  assert.equal(response.content.length, 1);
  assert.equal(response.content[0].type, 'text');
  const payload = JSON.parse(response.content[0].text);
  assert.deepEqual(payload, expected);
  assert.equal(JSON.stringify(response).includes(PRIVATE), false, 'Private task content must not leak.');
  assert.deepEqual(f.store.getTask(task.id), task, 'Showing metadata must not change the stored task.');
  assert.deepEqual(snapshotSqliteAuthority(f.dbPath, PROJECT), before,
    'Showing metadata must not change any task, resource, event, receipt or authority metadata.');
}

for (const era of ['legacy', 'modern']) {
  test(era + ' MCP shows real cancellation with persisted unassigned generation and coordination metadata',
    { timeout: 45000, concurrency: false }, async t => {
      const f = fixture(t);
      const created = f.store.createTask({ id: 'cancelled-task', title: PRIVATE,
        acceptance: PRIVATE, source: PRIVATE, nextAction: PRIVATE, role: ROLE, resource: RESOURCE,
      }, context(f.actor));
      assert.deepEqual(created.target, { kind: 'task', id: 'cancelled-task' });
      let task = f.store.getTask(created.target.id);
      assert.equal(task.revision, created.revision);
      assert.equal(task.assignmentGeneration, 0);
      const claimed = f.store.claimTask(task.id, {}, context(f.actor, task));
      assert.equal(claimed.target.kind, 'task');
      assert.equal(claimed.target.id, created.target.id);
      task = f.store.getTask(claimed.target.id);
      assert.equal(task.state, 'in_progress');
      assert.equal(task.assignmentGeneration, 1);
      assert.equal(task.assignment.generation, 1);
      assert.equal(task.assignment.renewalNumber, 0);
      assert.equal(task.assignment.expiresAt, new Date(2000000000000 + 60000).toISOString());
      assert.deepEqual({ id: task.id, revision: task.revision, state: task.state,
        assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration }, {
        id: claimed.target.id, revision: claimed.revision, state: claimed.result.state,
        assignmentId: claimed.result.assignmentId, assignmentGeneration: claimed.result.assignmentGeneration,
      });
      const session = await connect(f.root, era);
      f.cleanups.push(() => session.close());
      await showUnchanged(f, session, task, {
        ok: true, schema: 'shift.task-metadata.v1', projectId: PROJECT,
        id: task.id, revision: task.revision, state: 'in_progress',
        assignmentStatus: { state: 'live', expiresAt: task.assignment.expiresAt,
          lastConfirmationAt: new Date(2000000000000).toISOString(), lastWork: null, activity: 'unknown' },
        assignmentGeneration: 1, role: ROLE, resource: RESOURCE,
        assignment: { id: task.assignment.id, generation: 1,
          holder: { sessionUuid: f.actor.sessionUuid, name: f.actor.name },
          renewalNumber: 0, expiresAt: task.assignment.expiresAt }, run: null,
      });

      const cancelled = f.store.cancelTask(task.id, { reason: PRIVATE }, context(f.actor, task));
      const persisted = f.store.getTask(task.id);
      assert.equal(cancelled.target.kind, 'task');
      assert.deepEqual({ id: persisted.id, revision: persisted.revision, state: persisted.state }, {
        id: cancelled.target.id, revision: cancelled.revision, state: cancelled.result.state,
      });
      assert.equal(persisted.state, 'cancelled');
      assert.equal(persisted.assignment, null);
      assert.equal(persisted.assignmentGeneration, 2);
      assert.equal(persisted.role, ROLE);
      assert.equal(persisted.resource, RESOURCE);
      await showUnchanged(f, session, persisted, {
        ok: true, schema: 'shift.task-metadata.v1', projectId: PROJECT,
        id: persisted.id, revision: persisted.revision, state: 'cancelled',
        assignmentStatus: { state: 'unassigned', expiresAt: null, lastConfirmationAt: null, lastWork: null, activity: 'unknown' },
        assignmentGeneration: 2, role: ROLE, resource: RESOURCE, assignment: null, run: null,
      });
    });
}
