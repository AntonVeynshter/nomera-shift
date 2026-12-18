// Public start transport only. Real native setup creates/claims a fixture task;
// injected launch hooks then refuse before reservation, inspection or M05 dispatch.
// No launcher payload, owner-success receipt or live operation is constructed.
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
import { openStore, StoreError } from '../src/store.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Start transport caller' };
const OTHER = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Different environment caller' };
const PROOF = { payload: { kind: 'intent', ownerId: 'fixture-owner', ownerBindingRevision: 3,
  expiresAt: '2001-01-01T00:00:00.000Z', original: { text: '  Exact Ü\ttext\n  ', values: [false, null, 7] } },
  signature: 'invalid fixture signature; the public transport must not authorize' };
const COMMAND = 'commands/not-executed.json';
const owns = (value, key) => Object.hasOwn(value, key);

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-owner-start-')));
  const profile = initializeProject(root, { id: 'owner-start-transport' });
  const handles = [], cleanup = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { errors.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Start transport fixture cleanup failed.');
  });
  const native = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  handles.push(native);
  const id = randomUUID();
  native.createTask({ id, title: 'Check caller start operands.', acceptance: 'Observe the caller boundary.' },
    { actor: ACTOR, requestId: randomUUID() });
  const created = native.getTask(id);
  native.claimTask(id, {}, { actor: ACTOR, requestId: randomUUID(),
    expectedRevision: created.revision, assignmentId: null, assignmentGeneration: created.assignmentGeneration });
  const task = native.getTask(id);
  const calls = { opens: 0, closes: 0, launch: [], nativeLaunch: 0, inspect: 0 };
  const control = { beforeOpen() {} };
  const observedOpen = options => {
    calls.opens++;
    control.beforeOpen();
    const store = openStore(options);
    handles.push(store);
    return { ...store,
      authorizeLaunchTask() { calls.nativeLaunch++; assert.fail('Transport test must not dispatch native launch.'); },
      close() { calls.closes++; return store.close(); },
    };
  };
  const launch = args => {
    const captured = { projectId: args.profile.projectId, taskId: args.task.id };
    for (const key of ['actor', 'requestId', 'attemptId', 'commandRef', 'expectedRevision',
      'assignmentId', 'assignmentGeneration', 'ownerProof', 'expectedPolicyRevision']) {
      if (owns(args, key)) captured[key] = structuredClone(args[key]);
    }
    calls.launch.push(captured);
    // Do not call onReservation/onCommitted/onObserved/onRecovery or start M05.
    throw new StoreError('PROJECT_OWNER_SIGNATURE_INVALID', 'Explicit start transport boundary refusal.');
  };
  const inspect = () => { calls.inspect++; assert.fail('Start transport refusal must not inspect a run.'); };
  const events = () => native.events({ taskId: id, limit: 1000 }).items;
  return { root, profile, native, task, calls, control, cleanup, observedOpen, launch, inspect, events,
    taskBefore: structuredClone(task), eventsBefore: events(),
    operations: path.join(root, '.nomera-shift', 'operations') };
}
function request(f, extra = {}) {
  return { taskId: f.task.id, requestId: randomUUID(), attemptId: 'attempt-' + randomUUID(), commandRef: COMMAND,
    // Deliberately distinct valid observations: the caller must not refresh them.
    // M05/Store would judge them; this test stops before that execution boundary.
    expectedRevision: f.task.revision + 10, assignmentId: 'original-observed-assignment',
    assignmentGeneration: f.task.assignmentGeneration + 4, ...extra };
}
function cliArgs(f, input) {
  return ['task', 'start', input.taskId, '--project', f.root,
    '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
    '--request-id', input.requestId, '--attempt', input.attemptId, '--command', input.commandRef,
    '--revision', String(input.expectedRevision), '--assignment', input.assignmentId,
    '--generation', String(input.assignmentGeneration),
    ...(owns(input, 'ownerProof') ? ['--owner-proof', JSON.stringify(input.ownerProof)] : []),
    ...(owns(input, 'expectedPolicyRevision') ? ['--policy-revision', String(input.expectedPolicyRevision)] : [])];
}
async function cli(f, args) {
  const response = await runCLI(args, { cwd: f.root,
    env: { NOMERA_SHIFT_SESSION_ID: OTHER.sessionUuid, NOMERA_SHIFT_AGENT: OTHER.name },
    openStore: f.observedOpen, launch: f.launch, inspect: f.inspect });
  assert.equal(response.exitCode, 1, response.output);
  assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
  return JSON.parse(response.output);
}
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Start transport MCP fixture timed out.')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}
async function mcp(f) {
  const boundActor = { ...ACTOR };
  const server = createCallerBoundServer({ projectPath: f.root, actor: boundActor,
    env: { NOMERA_SHIFT_SESSION_ID: OTHER.sessionUuid, NOMERA_SHIFT_AGENT: OTHER.name },
    taskStore: f.observedOpen, taskLaunch: f.launch, taskInspector: f.inspect });
  Object.assign(boundActor, OTHER);
  const [wire, serverWire] = InMemoryTransport.createLinkedPair(), frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'owner-start-transport', version: '1' }, { capabilities: {} });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  return {
    async definitions() { return (await bounded(client.listTools())).tools; },
    async call(input) {
      await bounded(client.callTool({ name: 'shift_tasks_start', arguments: input }));
      const frame = frames.findLast(value => value.result?.content);
      assert.ok(frame?.result?.content);
      assert.ok(Buffer.byteLength(JSON.stringify(frame), 'utf8') <= 2048);
      return JSON.parse(frame.result.content[0].text);
    },
  };
}
function unchanged(f, requestId) {
  assert.equal(f.calls.nativeLaunch, 0);
  assert.equal(f.calls.inspect, 0);
  assert.equal(fs.existsSync(f.operations), false);
  assert.equal(f.native.getRequest(requestId), null);
  assert.deepEqual(f.native.getTask(f.task.id), f.taskBefore);
  assert.deepEqual(f.events(), f.eventsBefore);
}

for (const route of ['CLI', 'MCP']) for (const variant of [
  { name: 'omission', extra: {} },
  { name: 'proof only', extra: { ownerProof: PROOF } },
  { name: 'policy fence only', extra: { expectedPolicyRevision: 7 } },
  { name: 'proof and null policy', extra: { ownerProof: PROOF, expectedPolicyRevision: null } },
  { name: 'proof and original policy', extra: { ownerProof: PROOF, expectedPolicyRevision: 7 } },
]) {
  test(route + ' start preserves ' + variant.name + ' before a definite launcher refusal', async t => {
    const f = fixture(t);
    assert.equal(fs.existsSync(f.operations), false);
    const input = request(f, structuredClone(variant.extra)), original = structuredClone(input);
    const args = cliArgs(f, input);
    f.control.beforeOpen = () => {
      // Mutation happens after public normalization and before the launch hook.
      if (input.ownerProof) input.ownerProof.payload.original.text = 'mutated after normalization';
      input.expectedPolicyRevision = 999;
      input.expectedRevision = 999;
      input.assignmentId = 'mutated-assignment';
      if (owns(original, 'ownerProof')) {
        const proofIndex = args.indexOf('--owner-proof') + 1;
        args[proofIndex] = JSON.stringify(input.ownerProof);
      }
    };
    const result = route === 'CLI' ? await cli(f, args) : await (await mcp(f)).call(input);
    assert.equal(result.error?.code, 'PROJECT_OWNER_SIGNATURE_INVALID', JSON.stringify(result));
    assert.equal(result.effect, 'absent');
    assert.notEqual(result.committed, true);
    assert.equal(f.calls.opens, 1);
    assert.equal(f.calls.closes, 1);
    assert.equal(f.calls.launch.length, 1);
    const captured = f.calls.launch[0];
    assert.deepEqual({ ...captured, actor: { ...captured.actor, role: captured.actor.role ?? null } }, {
      projectId: f.profile.projectId, taskId: original.taskId, actor: { ...ACTOR, role: null },
      requestId: original.requestId, attemptId: original.attemptId, commandRef: original.commandRef,
      expectedRevision: original.expectedRevision, assignmentId: original.assignmentId,
      assignmentGeneration: original.assignmentGeneration,
      ...(owns(original, 'ownerProof') ? { ownerProof: original.ownerProof } : {}),
      ...(owns(original, 'expectedPolicyRevision') ? { expectedPolicyRevision: original.expectedPolicyRevision } : {}),
    });
    assert.equal(owns(captured, 'ownerProof'), owns(original, 'ownerProof'));
    assert.equal(owns(captured, 'expectedPolicyRevision'), owns(original, 'expectedPolicyRevision'));
    if (owns(original, 'ownerProof')) {
      assert.equal(input.ownerProof.payload.original.text, 'mutated after normalization');
      assert.equal(captured.ownerProof.payload.original.text, PROOF.payload.original.text);
    }
    unchanged(f, original.requestId);
  });
}

test('CLI start rejects malformed owner JSON and policy values before opening Store', async t => {
  const f = fixture(t);
  const input = request(f), base = cliArgs(f, input);
  for (const flags of [
    ['--owner-proof', '{broken'], ['--owner-proof', 'null'],
    ['--owner-proof', '[]'], ['--owner-proof', '"text"'],
    ['--policy-revision', '0'], ['--policy-revision', '-1'],
    ['--policy-revision', '1.5'], ['--policy-revision', 'NaN'],
    ['--policy-revision', '9007199254740992'],
  ]) {
    const result = await cli(f, [...base, ...flags]);
    assert.equal(result.error?.code, 'TASK_OPERATION_INPUT_INVALID', JSON.stringify(result));
  }
  const tooLarge = await cli(f, [...base, '--owner-proof', JSON.stringify({ text: '😀'.repeat(17000) })]);
  assert.equal(tooLarge.error?.code, 'ARGUMENT_TOO_LARGE', JSON.stringify(tooLarge));
  assert.equal(f.calls.opens, 0);
  assert.equal(f.calls.closes, 0);
  assert.equal(f.calls.launch.length, 0);
  unchanged(f, input.requestId);
});

test('MCP start keeps closed operands and refuses malformed owner fields before Store', async t => {
  const f = fixture(t), paired = await mcp(f), input = request(f);
  const definition = (await paired.definitions()).find(value => value.name === 'shift_tasks_start');
  assert.ok(definition);
  assert.equal(definition.inputSchema.additionalProperties, false);
  assert.equal(definition.inputSchema.required.includes('ownerProof'), false);
  assert.equal(definition.inputSchema.required.includes('expectedPolicyRevision'), false);
  assert.equal(owns(definition.inputSchema.properties, 'intentOnly'), true);
  for (const extra of [
    { ownerProof: null }, { ownerProof: [] }, { ownerProof: 'text' },
    { expectedPolicyRevision: 0 }, { expectedPolicyRevision: -1 },
    { expectedPolicyRevision: 1.5 }, { expectedPolicyRevision: '7' },
    { expectedPolicyRevision: 9007199254740992 },
    { actor: OTHER }, { projectId: 'another-project' }, { projectPath: f.root },
    { ownerPublicInput: {} }, { intentOnly: true },
    { ownerProof: { text: '😀'.repeat(17000) } },
  ]) {
    const result = await paired.call({ ...input, ...extra });
    assert.equal(result.error?.code, 'MCP_INPUT_INVALID', JSON.stringify(result));
  }
  assert.equal(f.calls.opens, 0);
  assert.equal(f.calls.closes, 0);
  assert.equal(f.calls.launch.length, 0);
  unchanged(f, input.requestId);
});
