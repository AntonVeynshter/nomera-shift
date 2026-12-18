// Caller transport controls only. Omitted owner fields use real native Store
// mutations. Supplied proof stops at a genuine contract refusal; replay fixtures
// contain canonical journal coordinates and never invent an owner success receipt.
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
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore, StoreError } from '../src/store.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import { captureProjectOwnerRequest } from '../src/project-owner-store.mjs';
import { ROLE_JOIN_MCP_DEFINITION, normalizeRoleJoinMCP, joinRole } from '../src/role-join.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Bound join caller A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Unbound caller B' };
const WORK = { id: 'join-owner-work', capacity: 1, criticality: 'high' };
const JOIN = { continueExisting: true, selection: { kind: 'role-join-v1' } };
const PROOF = {
  payload: { kind: 'intent', ownerId: 'fixture-owner', ownerBindingRevision: 1,
    expiresAt: '2001-01-01T00:00:00.000Z', executor: B, retained: { z: ['exact "text"', 'Ü'], a: 1 } },
  signature: 'invalid historical signature; caller capture must not verify it',
};
const REORDERED_PROOF = {
  signature: PROOF.signature,
  payload: { retained: { a: 1, z: ['exact "text"', 'Ü'] }, executor: { name: B.name, sessionUuid: B.sessionUuid },
    expiresAt: PROOF.payload.expiresAt, ownerBindingRevision: 1, ownerId: 'fixture-owner', kind: 'intent' },
};
const owns = (value, key) => Object.hasOwn(value, key);
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
const proofDigest = value => createHash('sha256')
  .update(canonicalJson(value, { maxBytes: 65536 })).digest('hex');
const inputError = error => error?.code === 'TASK_OPERATION_INPUT_INVALID';

test('public join keeps a closed DTO, opaque proof snapshot and optional independent policy fence', () => {
  assert.deepEqual(Object.keys(ROLE_JOIN_MCP_DEFINITION.inputSchema.properties).sort(), [
    'assignmentGeneration', 'assignmentId', 'expectedPolicyRevision', 'expectedRevision', 'ownerProof', 'requestId',
  ]);
  assert.deepEqual(ROLE_JOIN_MCP_DEFINITION.inputSchema.required, ['requestId']);
  assert.equal(ROLE_JOIN_MCP_DEFINITION.inputSchema.additionalProperties, false);
  const proof = structuredClone(PROOF);
  const normalized = normalizeRoleJoinMCP({ requestId: ' original join request ', ownerProof: proof,
    expectedPolicyRevision: 7, expectedRevision: 4, assignmentId: null, assignmentGeneration: 0 });
  assert.equal(normalized.requestId, ' original join request ');
  assert.deepEqual(normalized.ownerProof, PROOF);
  assert.notEqual(normalized.ownerProof, proof);
  proof.payload.retained.z.push('later caller mutation');
  assert.deepEqual(normalized.ownerProof, PROOF);
  assert.deepEqual(normalizeRoleJoinMCP({ requestId: 'bare' }), { requestId: 'bare' });
  const proofOnly = normalizeRoleJoinMCP({ requestId: 'proof-only', ownerProof: PROOF });
  assert.equal(owns(proofOnly, 'expectedPolicyRevision'), false);
  const fenceOnly = normalizeRoleJoinMCP({ requestId: 'fence-only', expectedPolicyRevision: null });
  assert.equal(owns(fenceOnly, 'ownerProof'), false);
  assert.equal(fenceOnly.expectedPolicyRevision, null);
  for (const extra of [
    { actor: B }, { projectId: 'override' }, { projectPath: 'override' }, { taskId: 'override' },
    { role: WORK.id }, { resource: 'override' }, { ownerProof: null }, { ownerProof: [] },
    { ownerProof: 'text' }, { expectedPolicyRevision: 0 }, { expectedPolicyRevision: -1 },
    { expectedPolicyRevision: 1.5 }, { expectedPolicyRevision: '7' },
  ]) assert.throws(() => normalizeRoleJoinMCP({ requestId: 'closed', ...extra }), inputError);
});

test('public join counts the complete encoded input against its existing 64 KiB cap', () => {
  const input = { requestId: 'byte-boundary', ownerProof: { padding: '' }, expectedPolicyRevision: null };
  input.ownerProof.padding = 'x'.repeat(65536 - bytes(input));
  assert.equal(bytes(input), 65536);
  assert.deepEqual(normalizeRoleJoinMCP(input), input);
  assert.throws(() => normalizeRoleJoinMCP({ ...input,
    ownerProof: { padding: input.ownerProof.padding + 'x' } }), inputError);
});

function fixture(t, withTask = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-owner-join-')));
  const profile = initializeProject(root, { id: 'owner-join-transport' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const document = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  fs.writeFileSync(profileFile, JSON.stringify({ ...document, roles: [WORK] }) + '\n');
  const handles = [], cleanup = [], calls = { opens: 0, roleReads: 0, dispatch: [], closes: 0 };
  const raw = options => openStore({ ...options, now: () => 2_000_000_000_000, leaseMs: 60_000 });
  const native = raw({ ...taskStoreOptions(profile), initialize: true, authorize: () => true,
    rolePolicies: { [WORK.id]: { capacity: WORK.capacity } } });
  handles.push(native);
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { errors.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Role join proof fixture cleanup failed.');
  });
  let task = null;
  if (withTask) {
    const id = randomUUID();
    native.createTask({ id, role: WORK.id, title: 'Join the original eligible work.',
      acceptance: 'Preserve the selected task and original request.' }, { actor: A, requestId: randomUUID() });
    task = native.getTask(id);
  }
  const snapshot = () => ({ task: task && native.getTask(task.id),
    events: native.events({ limit: 1000 }).items, policy: native.getRolePolicy(),
    profile: fs.readFileSync(profileFile, 'utf8') });
  const observedOpen = refuseProof => options => {
    calls.opens++;
    const handle = raw(options); handles.push(handle);
    const read = handle.getRoleContext.bind(handle), claim = handle.claimTask.bind(handle), close = handle.close.bind(handle);
    handle.getRoleContext = (...args) => { calls.roleReads++; return read(...args); };
    handle.claimTask = (taskId, input, context, outcomeOptions) => {
      calls.dispatch.push({ taskId, input: structuredClone(input), context: structuredClone(context), outcomeOptions });
      if (refuseProof) throw new StoreError('PROJECT_OWNER_SIGNATURE_INVALID', 'Caller-contract proof refusal.');
      return claim(taskId, input, context, outcomeOptions);
    };
    handle.close = () => { calls.closes++; return close(); };
    return handle;
  };
  return { root, profile, native, task, calls, cleanup, snapshot, observedOpen };
}
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Paired join proof fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}
async function mcp(f, open) {
  const launchActor = { ...A };
  const server = createCallerBoundServer({ projectPath: f.root, actor: launchActor,
    env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name }, taskStore: open });
  Object.assign(launchActor, B);
  const [wire, serverWire] = InMemoryTransport.createLinkedPair(), frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'owner-role-join-transport-test', version: '1' }, { capabilities: {} });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally { try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } } }
  });
  await bounded(client.connect(wire));
  return async input => {
    const from = frames.length;
    await bounded(client.callTool({ name: 'shift_roles_join', arguments: input }));
    const frame = frames.slice(from).findLast(value => value.result?.content);
    assert.ok(frame?.result?.content);
    assert.ok(bytes(frame) + 1 <= 2048, JSON.stringify(frame));
    const result = JSON.parse(frame.result.content[0].text);
    assert.equal(frame.result.isError === true, result.ok === false);
    return result;
  };
}
async function cli(f, input, open, extraFlags = []) {
  const flags = ['role', 'join', '--project', f.root, '--request-id', input.requestId,
    '--agent-id', A.sessionUuid, '--agent', A.name, ...extraFlags];
  if (owns(input, 'ownerProof')) flags.push('--owner-proof', JSON.stringify(input.ownerProof));
  if (owns(input, 'expectedPolicyRevision')) flags.push('--policy-revision', String(input.expectedPolicyRevision));
  const result = await runCLI(flags, { cwd: f.root,
    env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name }, openStore: open });
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
  return { exitCode: result.exitCode, value: JSON.parse(result.output) };
}

test('CLI join rejects malformed owner flags before opening the Store', async t => {
  const f = fixture(t), before = f.snapshot();
  for (const flags of [
    ['--owner-proof', '{broken'], ['--owner-proof', 'null'], ['--owner-proof', '[]'],
    ['--policy-revision', '0'], ['--policy-revision', '-1'], ['--policy-revision', '1.5'],
  ]) {
    const response = await cli(f, { requestId: randomUUID() }, f.observedOpen(true), flags);
    assert.equal(response.exitCode, 1);
    assert.equal(response.value.error.code, 'TASK_OPERATION_INPUT_INVALID');
  }
  assert.equal(f.calls.opens, 0);
  assert.equal(f.calls.dispatch.length, 0);
  assert.deepEqual(f.snapshot(), before);
});

for (const route of ['CLI', 'MCP']) for (const supplied of [false, true]) {
  test(route + ' join ' + (supplied ? 'preserves owner proof and selected fences through refusal'
    : 'keeps the native omission digest'), async t => {
    const f = fixture(t), before = f.snapshot();
    const input = { requestId: randomUUID(), ...(supplied ? { ownerProof: PROOF, expectedPolicyRevision: 7 } : {}) };
    const open = f.observedOpen(supplied);
    let result;
    if (route === 'CLI') {
      const response = await cli(f, input, open);
      assert.equal(response.exitCode, supplied ? 1 : 0, JSON.stringify(response.value));
      result = response.value;
    } else result = await (await mcp(f, open))(input);
    assert.equal(f.calls.opens, 1);
    assert.equal(f.calls.closes, 1);
    assert.equal(f.calls.roleReads, 1);
    assert.equal(f.calls.dispatch.length, 1);
    const dispatch = f.calls.dispatch[0];
    assert.equal(dispatch.taskId, f.task.id);
    assert.deepEqual(dispatch.input, JOIN);
    assert.deepEqual({ ...dispatch.context, actor: { ...dispatch.context.actor, role: dispatch.context.actor.role ?? null } }, {
      actor: { ...A, role: null }, requestId: input.requestId, expectedRevision: f.task.revision,
      assignmentId: null, assignmentGeneration: f.task.assignmentGeneration,
      ...(supplied ? { ownerProof: PROOF, expectedPolicyRevision: 7 } : {}),
    });
    assert.equal(dispatch.outcomeOptions.includeOutcome, true);
    if (supplied) {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'PROJECT_OWNER_SIGNATURE_INVALID', JSON.stringify(result));
      assert.equal(result.effect, 'absent');
      assert.notEqual(result.committed, true);
      assert.equal(f.native.getRequest(input.requestId), null);
      assert.deepEqual(f.snapshot(), before);
    } else {
      assert.equal(result.ok, true, JSON.stringify(result));
      const receipt = f.native.getRequest(input.requestId);
      const original = { projectId: f.profile.projectId, operation: 'claim', targetId: f.task.id,
        actor: { ...A, role: null }, expectedRevision: f.task.revision, assignmentId: null,
        assignmentGeneration: f.task.assignmentGeneration, input: JOIN };
      assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON(original)).digest('hex'));
      assert.equal(f.native.getTask(f.task.id).assignment.holder.sessionUuid, A.sessionUuid);
      assert.equal(f.snapshot().events.length, before.events.length + 1);
      assert.equal(owns(dispatch.context, 'ownerProof'), false);
      assert.equal(owns(dispatch.context, 'expectedPolicyRevision'), false);
    }
  });
}

test('join with no eligible work records no request and does not dispatch an opaque proof', async t => {
  const f = fixture(t, false), before = f.snapshot(), requestId = randomUUID();
  const result = await (await mcp(f, f.observedOpen(true)))({ requestId, ownerProof: PROOF, expectedPolicyRevision: null });
  assert.equal(result.ok, true);
  assert.equal(result.task, null);
  assert.equal(result.requestRecorded, false);
  assert.equal(f.calls.opens, 1);
  assert.equal(f.calls.closes, 1);
  assert.equal(f.calls.roleReads, 1);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.native.getRequest(requestId), null);
  assert.deepEqual(f.snapshot(), before);
});

const MATCH_ONLY = new Error('Matched historical join; no owner outcome is supplied.');
const STORE_MATCH_ONLY = new Error('Legacy canonical request reached Store; no owner outcome is supplied.');
const BUDGET = { remainingMs: () => 60000 };
function noCurrentRead() { assert.fail('Historical join cannot read current authority, role, task or run state.'); }
function originalRequest(operation, input, context) {
  return { projectId: 'join-contract-project', operation, targetId: 'join-contract-task',
    actor: { sessionUuid: context.actor.sessionUuid.toLowerCase(), name: context.actor.name, role: context.actor.role ?? null },
    expectedRevision: context.expectedRevision ?? null, assignmentId: context.assignmentId ?? null,
    ...(owns(context, 'assignmentGeneration') ? { assignmentGeneration: context.assignmentGeneration } : {}), input };
}
function capturedRequest(operation, input, context) {
  const request = originalRequest(operation, input, context);
  return captureProjectOwnerRequest({ request, requestId: context.requestId,
    proof: context.ownerProof, expectedPolicyRevision: context.expectedPolicyRevision })?.canonicalRequest ?? request;
}
function historicalContext(owner = true) {
  return { actor: A, requestId: 'original-join-contract', expectedRevision: 4, assignmentId: null,
    assignmentGeneration: 0, ...(owner ? { ownerProof: PROOF, expectedPolicyRevision: 7 } : {}) };
}
function operationInput(operation) {
  return operation === 'claim' ? structuredClone(JOIN)
    : { reason: 'Original expired task.', nextAction: 'Retain this original work.', selection: { kind: 'role-join-v1' } };
}

// These public journal coordinates deliberately carry no retained success
// receipt. The callback stops before Store outcome retrieval or redispatch.
function modernContract(operation = 'claim', { input = operationInput(operation), owner = true } = {}) {
  const context = historicalContext(owner);
  const canonical = capturedRequest(operation, input, context);
  const fingerprint = { projectId: canonical.projectId, operation, requestId: context.requestId,
    target: { kind: 'task', id: canonical.targetId }, actorId: A.sessionUuid,
    revision: 5, eventSeq: 17, digest: digest(canonical) };
  const event = { seq: 17, projectId: canonical.projectId, taskId: canonical.targetId, action: operation,
    beforeRevision: 4, afterRevision: 5, actor: { ...A, role: null },
    details: { requestId: context.requestId, assignmentBefore: null, assignmentGenerationBefore: 0,
      ...(operation === 'takeover' ? { reason: input.reason, nextAction: input.nextAction } : {}),
      ...(owner ? { projectOwner: { proofDigest: proofDigest(PROOF), policyRevision: 7,
        ownerId: 'fixture-owner', ownerBindingRevision: 1, executor: A, authorityKind: 'project_owner' } } : {}) } };
  const store = {
    getRequestEvidence(requestId) { assert.equal(requestId, context.requestId); return { receipt: null, committed: fingerprint }; },
    events(options) { assert.deepEqual(options, { afterSeq: 16, taskId: canonical.targetId, limit: 1 }); return { items: [event] }; },
    getRequest: noCurrentRead, getTask: noCurrentRead, getRoleContext: noCurrentRead, getRolePolicy: noCurrentRead,
    claimTask: noCurrentRead, takeoverTask: noCurrentRead,
  };
  const request = { requestId: context.requestId, ...(owner ? { ownerProof: PROOF, expectedPolicyRevision: 7 } : {}) };
  return { event, fingerprint, request, invoke(inputRequest = request, actor = A, onReplayMatch = () => { throw MATCH_ONLY; }) {
    return joinRole(store, { projectId: canonical.projectId }, inputRequest, actor, { operationContext: BUDGET, onReplayMatch });
  } };
}

for (const operation of ['claim', 'takeover']) {
  test('modern ' + operation + ' join replay matches canonical owner evidence before a fresh authority or time check', () => {
    const f = modernContract(operation), before = structuredClone(f.event);
    for (const proof of [PROOF, REORDERED_PROOF]) {
      let matched = 0;
      assert.throws(() => f.invoke({ ...f.request, ownerProof: proof }, A, value => {
        matched++;
        assert.deepEqual(value.fingerprint, f.fingerprint);
        assert.equal(value.receipt, null);
        throw MATCH_ONLY;
      }), error => error === MATCH_ONLY);
      assert.equal(matched, 1);
    }
    assert.deepEqual(f.event, before);
  });
}

test('modern join rejects changed proof, policy fence, bound actor and explicit task fences before replay callback', () => {
  const f = modernContract();
  const requests = [
    { ...f.request, ownerProof: { ...PROOF, signature: PROOF.signature + ' changed' } },
    { ...f.request, expectedPolicyRevision: 8 },
    { requestId: f.request.requestId, ownerProof: PROOF },
    { requestId: f.request.requestId, expectedPolicyRevision: 7 },
    { ...f.request, expectedRevision: 5 }, { ...f.request, assignmentId: 'different-assignment' },
    { ...f.request, assignmentGeneration: 1 },
  ];
  let matched = 0;
  for (const request of requests) assert.throws(() => f.invoke(request, A, () => { matched++; }),
    error => error?.code === 'REQUEST_ID_CONFLICT');
  assert.throws(() => f.invoke(f.request, B, () => { matched++; }), error => error?.code === 'REQUEST_ID_CONFLICT');
  assert.equal(matched, 0);
});

test('modern join retains selection identity and does not invent owner metadata for old requests', () => {
  const wrong = modernContract('claim', { input: { ...JOIN, selection: { kind: 'different-selection' } } });
  assert.throws(() => wrong.invoke(), error => error?.code === 'REQUEST_ID_REUSED');
  const legacy = modernContract('claim', { owner: false });
  assert.throws(() => legacy.invoke({ ...legacy.request, expectedPolicyRevision: 7 }), error => error === MATCH_ONLY);
  assert.throws(() => legacy.invoke({ ...legacy.request, ownerProof: PROOF, expectedPolicyRevision: 7 }),
    error => error?.code === 'REQUEST_ID_CONFLICT');
});

test('modern join leaves malformed historical owner metadata indeterminate before marker matching', () => {
  for (const metadata of [null, [], {}, { proofDigest: proofDigest(PROOF) },
    { proofDigest: proofDigest(PROOF), policyRevision: 0 }, { proofDigest: proofDigest(PROOF), policyRevision: '7' },
    { proofDigest: 'A'.repeat(64), policyRevision: 7 }, { proofDigest: proofDigest(PROOF) + '\n', policyRevision: 7 }]) {
    const f = modernContract();
    f.event.details.projectOwner = structuredClone(metadata);
    let matched = 0;
    assert.throws(() => f.invoke(f.request, A, () => { matched++; }),
      error => error?.code === 'REQUEST_REPLAY_UNAVAILABLE' && error?.details?.indeterminate === true &&
        error?.details?.dispatched === false);
    assert.equal(matched, 0);
  }
});

// Legacy adapter replay keeps its own canonical comparison. This contract Store
// uses the actual M03 capture and throws at a match instead of faking a receipt.
function legacyContract(operation, input = operationInput(operation)) {
  const original = historicalContext(), canonical = capturedRequest(operation, input, original);
  const previous = { requestId: original.requestId, operation, request: canonical }, calls = [];
  const dispatch = (taskId, suppliedInput, context, options) => {
    calls.push({ taskId, input: structuredClone(suppliedInput), context: structuredClone(context), options });
    assert.equal(taskId, canonical.targetId);
    assert.deepEqual(options, { includeOutcome: true });
    if (digest(capturedRequest(operation, suppliedInput, context)) !== digest(canonical)) {
      throw new StoreError('REQUEST_ID_CONFLICT', 'Legacy Store canonical replay refused changed operands.');
    }
    throw STORE_MATCH_ONLY;
  };
  const store = { getRequest(requestId) { assert.equal(requestId, original.requestId); return previous; },
    claimTask: dispatch, takeoverTask: dispatch, getTask: noCurrentRead, getRoleContext: noCurrentRead, getRolePolicy: noCurrentRead };
  const request = { requestId: original.requestId, ownerProof: PROOF, expectedPolicyRevision: 7 };
  return { previous, calls, request, invoke(inputRequest = request, actor = A) {
    return joinRole(store, { projectId: canonical.projectId }, inputRequest, actor, {
      operationContext: BUDGET, onReplayMatch() { assert.fail('Legacy Store must decide its own canonical replay.'); },
    });
  } };
}

for (const operation of ['claim', 'takeover']) {
  test('legacy ' + operation + ' join forwards original owner context and leaves canonical replay to Store', () => {
    const f = legacyContract(operation), before = structuredClone(f.previous);
    assert.throws(() => f.invoke({ ...f.request, ownerProof: REORDERED_PROOF }), error => error === STORE_MATCH_ONLY);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].context, { requestId: f.request.requestId, actor: A, ownerProof: REORDERED_PROOF,
      expectedPolicyRevision: 7, expectedRevision: 4, assignmentId: null, assignmentGeneration: 0 });
    for (const request of [
      { ...f.request, ownerProof: { ...PROOF, signature: PROOF.signature + ' changed' } },
      { ...f.request, expectedPolicyRevision: 8 }, { requestId: f.request.requestId },
      { ...f.request, expectedRevision: 5 },
    ]) assert.throws(() => f.invoke(request), error => error?.code === 'REQUEST_ID_CONFLICT');
    assert.throws(() => f.invoke(f.request, B), error => error?.code === 'REQUEST_ID_CONFLICT');
    assert.deepEqual(f.previous, before);
  });
}

test('legacy join refuses a different selection marker before native dispatch', () => {
  const f = legacyContract('claim', { ...JOIN, selection: { kind: 'different-selection' } });
  assert.throws(() => f.invoke(), error => error?.code === 'REQUEST_ID_REUSED');
  assert.equal(f.calls.length, 0);
});
