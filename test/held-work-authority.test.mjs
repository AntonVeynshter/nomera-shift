// Closing, reopening
// and editing work assigned to another session belongs to its holder and the
// coordinators; expired-work takeover is on unless the profile turns it off.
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
import { authorizeTaskOperation, mayChangeHeldWork } from '../src/task-operations.mjs';

const HOLDER = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Holder' };
const OTHER = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Other session' };
const COORDINATOR = { sessionUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Coordinator' };
const tool = operation => 'shift_tasks_' + operation.replaceAll('-', '_');
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('MCP fixture timed out')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

function fixture(t, policy) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-held-work-')));
  const profile = initializeProject(root, { id: 'held-work' });
  const file = path.join(root, '.nomera-shift', 'profile.json');
  if (policy) {
    const data = JSON.parse(fs.readFileSync(file));
    data.policy = { ...(data.policy ?? {}), ...policy };
    fs.writeFileSync(file, JSON.stringify(data) + '\n');
  }
  const settings = taskStoreOptions(profile);
  const handles = [], cleanup = [];
  const open = extra => { const store = openStore({ ...settings, authorize: () => true, ...extra }); handles.push(store); return store; };
  const store = open({ initialize: true });
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    for (const handle of handles) { try { handle.close(); } catch {} }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const create = (id = randomUUID()) => {
    store.createTask({ id, title: 'Held work', acceptance: 'Keep the holder in charge.' }, context(HOLDER));
    return store.getTask(id);
  };
  const claim = (task, actor = HOLDER, at) => {
    const owner = at === undefined ? store : open({ now: () => at });
    owner.claimTask(task.id, {}, context(actor, task));
    return store.getTask(task.id);
  };
  const cli = async (operation, task, actor, fields = {}) => {
    const args = ['task', operation, task.id, '--project', root, '--agent-id', actor.sessionUuid,
      '--agent', actor.name, '--request-id', randomUUID(), '--revision', String(task.revision),
      ...(task.assignment ? ['--assignment', task.assignment.id] : ['--unassigned']),
      '--generation', String(task.assignmentGeneration)];
    for (const [key, value] of Object.entries(fields)) args.push('--' + key, typeof value === 'string' ? value : JSON.stringify(value));
    const response = await runCLI(args, { cwd: root, env: {} });
    return { ...JSON.parse(response.output), exitCode: response.exitCode };
  };
  const mcp = async actor => {
    const [wire, serverWire] = InMemoryTransport.createLinkedPair();
    const frames = [];
    const reply = serverWire.send.bind(serverWire);
    serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
    const client = new Client({ name: 'held-work-test', version: '1' }, { capabilities: {} });
    const serving = await serveStdio(() => createCallerBoundServer({ projectPath: root, actor, env: {} }), { transport: serverWire });
    cleanup.push(async () => {
      try { await bounded(client.close()); }
      finally { try { await bounded(serving.close()); } finally { await wire.close(); await serverWire.close(); } }
    });
    await bounded(client.connect(wire));
    return async (operation, task, fields = {}) => {
      await bounded(client.callTool({ name: tool(operation), arguments: {
        taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
        assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration, ...fields } }));
      return JSON.parse(frames.findLast(value => value.result?.content).result.content[0].text);
    };
  };
  return { root, store, create, claim, cli, mcp };
}

const changes = { title: 'Changed by someone else' };
const refusedCode = result => result.error?.code ?? result.code;

test('another session cannot close, reopen or edit held work through the CLI; holder and coordinator can', { timeout: 30000 }, async t => {
  const f = fixture(t, { coordinatorSessionUuids: [COORDINATOR.sessionUuid] });
  const held = f.claim(f.create());
  const events = f.store.events({ limit: 1000 }).items.length;
  for (const [operation, fields] of [['close-as-not-relevant', { reason: 'Not mine.' }], ['edit', { changes }]]) {
    const result = await f.cli(operation, held, OTHER, fields);
    assert.equal(result.ok, false, operation + ' ' + JSON.stringify(result));
    assert.equal(refusedCode(result), 'NOT_AUTHORIZED', operation);
    assert.equal(result.effect, 'absent', operation);
  }
  assert.equal(f.store.events({ limit: 1000 }).items.length, events, 'Refusals write nothing.');
  assert.deepEqual(f.store.getTask(held.id), held);

  // The reported bypass: close, reopen and claim by another session.
  const coordinatorEdit = await f.cli('edit', held, COORDINATOR, { changes });
  assert.equal(coordinatorEdit.ok, true, JSON.stringify(coordinatorEdit));
  const edited = f.store.getTask(held.id);
  const holderEdit = await f.cli('edit', edited, HOLDER, { changes: { title: 'Changed by the holder' } });
  assert.equal(holderEdit.ok, true, JSON.stringify(holderEdit));
  const closed = await f.cli('close-as-not-relevant', f.store.getTask(held.id), COORDINATOR, { reason: 'Superseded.' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(f.store.getTask(held.id).state, 'cancelled');
});

test('the holder may close and reopen its own work; unassigned work stays open to every session', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const held = f.claim(f.create());
  const closed = await f.cli('close-as-not-relevant', held, HOLDER, { reason: 'Superseded.' });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const cancelled = f.store.getTask(held.id);
  assert.equal(cancelled.assignment, null);
  const reopened = await f.cli('reopen', cancelled, OTHER, { reason: 'Needed again.' });
  assert.equal(reopened.ok, true, JSON.stringify(reopened));
  const free = f.create();
  const edited = await f.cli('edit', free, OTHER, { changes });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  const freeClosed = await f.cli('close-as-not-relevant', f.store.getTask(free.id), OTHER, { reason: 'Duplicate.' });
  assert.equal(freeClosed.ok, true, JSON.stringify(freeClosed));
});

test('MCP refuses another session in the same way and admits a coordinator', { timeout: 30000 }, async t => {
  const f = fixture(t, { coordinatorSessionUuids: [COORDINATOR.sessionUuid] });
  const held = f.claim(f.create());
  const other = await f.mcp(OTHER);
  for (const [operation, fields] of [['close-as-not-relevant', { reason: 'Not mine.' }], ['edit', { changes }]]) {
    const result = await other(operation, held, fields);
    assert.equal(refusedCode(result), 'NOT_AUTHORIZED', operation + ' ' + JSON.stringify(result));
  }
  assert.deepEqual(f.store.getTask(held.id), held);
  const coordinator = await f.mcp(COORDINATOR);
  const result = await coordinator('close-as-not-relevant', held, { reason: 'Superseded.' });
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('expired-work takeover is on by default and off only when the profile says false', { timeout: 30000 }, async t => {
  for (const [label, policy, expected] of [['default profile', undefined, true], ['explicit true', { allowExpiredAssignmentTakeover: true }, true],
    ['explicit false', { allowExpiredAssignmentTakeover: false }, false]]) {
    const f = fixture(t, policy);
    const task = f.create();
    const expired = f.claim(task, HOLDER, Date.now() - 86400000);
    const result = await f.cli('takeover', expired, OTHER, { reason: 'The holder is gone.', next: 'Continue the work.' });
    if (expected) {
      assert.equal(result.ok, true, label + ' ' + JSON.stringify(result));
      assert.equal(f.store.getTask(task.id).assignment.holder.sessionUuid, OTHER.sessionUuid, label);
    } else {
      assert.equal(refusedCode(result), 'NOT_AUTHORIZED', label + ' ' + JSON.stringify(result));
    }
  }
});

test('the shared predicate decides held-work authority for every transport', () => {
  const assigned = { assignment: { holder: { sessionUuid: HOLDER.sessionUuid.toUpperCase() } } };
  const profile = { policy: { coordinatorSessionUuids: [COORDINATOR.sessionUuid.toUpperCase()] } };
  for (const action of ['edit', 'cancel', 'reopen']) {
    assert.equal(authorizeTaskOperation(profile, { action, actor: OTHER, task: assigned, input: {} }), false, action);
    assert.equal(authorizeTaskOperation(profile, { action, actor: HOLDER, task: assigned, input: {} }), true, action);
    assert.equal(authorizeTaskOperation(profile, { action, actor: COORDINATOR, task: assigned, input: {} }), true, action);
    assert.equal(authorizeTaskOperation(profile, { action, actor: OTHER, task: { assignment: null }, input: {} }), true, action);
  }
  assert.equal(mayChangeHeldWork({}, { actor: OTHER, task: { assignment: { holder: null } } }), false,
    'An assignment without a known holder is not open to everyone.');
  assert.equal(authorizeTaskOperation({}, { action: 'comment', actor: OTHER, task: assigned, input: {} }), true,
    'Comments are not held-work changes.');
});
