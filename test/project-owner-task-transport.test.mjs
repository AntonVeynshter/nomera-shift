// Author controls for the nineteen task DTOs and existing caller routes.
// Omitted owner fields use real native mutations. Supplied proof uses a definite
// contract refusal, never fabricated owner authentication or a success receipt.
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
import { TASK_OPERATION_REGISTRY, normalizeTaskOperationCLI, normalizeTaskOperationMCP,
  normalizeTaskOwnerContextCLI, dispatchTaskOperation, taskOperationContext } from '../src/task-operations.mjs';
import { readTaskReplay, matchTaskReplay, replayWaitTask, replayResumeTask } from '../src/role-join.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Task transport caller A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Unbound caller B' };
const PROOF = {
  payload: { kind: 'intent', ownerId: 'fixture-owner', ownerBindingRevision: 1,
    expiresAt: '2001-01-01T00:00:00.000Z', executor: B,
    retained: { z: ['exact "text"', 'Ü'], a: 1 } },
  signature: 'invalid historical signature; caller capture must not verify it',
};
const REORDERED_PROOF = {
  signature: PROOF.signature,
  payload: { retained: { a: 1, z: ['exact "text"', 'Ü'] }, executor: { name: B.name, sessionUuid: B.sessionUuid },
    expiresAt: PROOF.payload.expiresAt, ownerBindingRevision: 1, ownerId: 'fixture-owner', kind: 'intent' },
};
const ABSENT = Symbol('absent');
const owns = (value, key) => Object.hasOwn(value, key);
const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
const proofDigest = value => createHash('sha256')
  .update(canonicalJson(value, { maxBytes: 65536 })).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const tool = action => TASK_OPERATION_REGISTRY[action].mcp.name;

// Literal valid operands make adding the two optional fields observable at every
// closed external boundary, without constructing domain-success responses.
const samples = {
  edit: { input: { changes: { title: '  Retain title  ', next: 'Next\nline' } },
    flags: { changes: '{"title":"  Retain title  ","next":"Next\\nline"}' } },
  'close-as-not-relevant': { input: { reason: 'Superseded work' }, flags: { reason: 'Superseded work' } },
  release: { input: { reason: 'Handoff', next: 'Read checkpoint' }, flags: { reason: 'Handoff', next: 'Read checkpoint' } },
  takeover: { input: { reason: 'Expired holder', next: 'Read checkpoint' }, flags: { reason: 'Expired holder', next: 'Read checkpoint' } },
  reopen: { input: { reason: 'Requirement active' }, flags: { reason: 'Requirement active' } },
  comment: { input: { text: 'Keep exact text.' }, flags: { text: 'Keep exact text.' } },
  renew: { input: { renewalNumber: 0, progress: 'Progress', evidence: 'fixture:evidence' },
    flags: { 'renewal-number': '0', progress: 'Progress', evidence: 'fixture:evidence' } },
  'bind-resource': { input: { resource: 'fixture:resource' }, flags: { resource: 'fixture:resource' } },
  'author-accept': { input: { decision: 'accepted', evidence: 'fixture:evidence' },
    flags: { decision: 'accepted', evidence: 'fixture:evidence' } },
  transfer: { input: { to: B, reason: 'Continue work' },
    flags: { 'to-agent-id': B.sessionUuid, 'to-agent': B.name, reason: 'Continue work' } },
  reassign: { input: { to: B, reason: 'Continue work' },
    flags: { 'to-agent-id': B.sessionUuid, 'to-agent': B.name, reason: 'Continue work' } },
  'question-read': { input: { questionId: 'question-1' }, flags: {} },
  'question-resolve': { input: { questionId: 'question-1', text: 'Resolved.' }, flags: { text: 'Resolved.' } },
  claim: { input: { prepare: true }, flags: { prepare: true } },
  create: { input: { id: 'new-task', title: 'New work', acceptance: 'Inspect the result.' },
    flags: { id: 'new-task', title: 'New work', acceptance: 'Inspect the result.' } },
  finish: { input: { verification: { ref: 'verification:fixture' } }, flags: { evidence: 'verification:fixture' } },
  review: { input: { decision: 'accepted', artifact: 'fixture:artifact', reason: 'Read the result.' },
    flags: { decision: 'accepted', artifact: 'fixture:artifact', reason: 'Read the result.' } },
  resume: { input: {}, flags: {} },
  wait: { input: { runId: 'fixture-run', next: 'Observe this run.', release: true },
    flags: { run: 'fixture-run', next: 'Observe this run.', release: true } },
};
function sample(action) {
  const requestId = 'original-' + action;
  const base = action === 'create' ? { requestId } : {
    taskId: 'task-1', requestId, expectedRevision: 4, assignmentId: 'assignment-1', assignmentGeneration: 2,
  };
  const flags = action === 'create' ? { 'request-id': requestId } : {
    'request-id': requestId, revision: '4', assignment: 'assignment-1', generation: '2',
  };
  return {
    input: { ...base, ...structuredClone(samples[action].input) },
    parsed: { positional: ['task', action, ...(action === 'create' ? [] : ['task-1']),
      ...(action.startsWith('question-') ? ['question-1'] : [])],
    flags: { ...flags, ...samples[action].flags } },
    context: { actor: A, requestId,
      ...(action === 'create' ? {} : { expectedRevision: 4, assignmentId: 'assignment-1', assignmentGeneration: 2 }),
      ...(action === 'renew' ? { expectedRenewalNumber: 0 } : {}) },
  };
}

test('all nineteen closed task boundaries retain optional proof/fence and omission in CLI, MCP and dispatch', () => {
  assert.deepEqual(Object.keys(TASK_OPERATION_REGISTRY), Object.keys(samples));
  for (const action of Object.keys(samples)) {
    const definition = TASK_OPERATION_REGISTRY[action], original = sample(action);
    assert.equal(definition.inputSchema.additionalProperties, false);
    assert.equal(definition.inputSchema.required.includes('ownerProof'), false);
    assert.equal(definition.inputSchema.required.includes('expectedPolicyRevision'), false);
    for (const revision of [7, null]) {
      const extra = { ownerProof: PROOF, expectedPolicyRevision: revision };
      const supplied = { ...original.input, ...extra };
      const parsed = { ...original.parsed, flags: { ...original.parsed.flags,
        'owner-proof': JSON.stringify(PROOF), 'policy-revision': String(revision) } };
      const fromMCP = normalizeTaskOperationMCP(tool(action), supplied);
      const fromCLI = normalizeTaskOperationCLI(parsed);
      assert.deepEqual(fromMCP, { operation: action, ...supplied });
      assert.deepEqual(fromCLI, fromMCP);
      for (const normalized of [fromMCP, fromCLI]) {
        const expectedContext = { ...original.context, ...extra,
          ...(action === 'wait' ? { ownerPublicInput: structuredClone(samples.wait.input) } : {}) };
        assert.deepEqual(taskOperationContext(normalized, A), expectedContext);
        const calls = [];
        const refusal = new StoreError('PROJECT_OWNER_SIGNATURE_INVALID', 'Dispatch contract refusal.');
        const store = { [definition.service.method](...args) { calls.push(args); throw refusal; } };
        assert.throws(() => dispatchTaskOperation(store, normalized, A, { includeOutcome: true }),
          error => error === refusal);
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0].at(-2), expectedContext);
        assert.deepEqual(calls[0].at(-1), { includeOutcome: true });
        for (const operand of calls[0].slice(0, -2)) if (operand && typeof operand === 'object') {
          assert.equal(owns(operand, 'ownerProof'), false);
          assert.equal(owns(operand, 'expectedPolicyRevision'), false);
        }
      }
      assert.deepEqual(supplied.ownerProof, PROOF);
    }
    for (const normalized of [
      normalizeTaskOperationMCP(tool(action), original.input),
      normalizeTaskOperationCLI(original.parsed),
    ]) {
      assert.equal(owns(normalized, 'ownerProof'), false);
      assert.equal(owns(normalized, 'expectedPolicyRevision'), false);
      assert.deepEqual(taskOperationContext(normalized, A), original.context);
    }
  }
});

test('task owner fields remain optional and closed, without accepting caller identity or malformed proof/fence', () => {
  for (const action of Object.keys(samples)) {
    const original = sample(action);
    for (const extra of [{ actor: B }, { projectId: 'another-project' }, { ownerProof: null },
      { ownerProof: [] }, { ownerProof: 'text' }, { expectedPolicyRevision: 0 },
      { expectedPolicyRevision: -1 }, { expectedPolicyRevision: 1.5 }, { expectedPolicyRevision: '7' }]) {
      assert.throws(() => normalizeTaskOperationMCP(tool(action), { ...original.input, ...extra }),
        error => error?.code === 'TASK_OPERATION_INPUT_INVALID');
    }
    for (const fields of [
      { 'owner-proof': '{broken' }, { 'owner-proof': 'null' }, { 'owner-proof': '[]' },
      { 'policy-revision': '0' }, { 'policy-revision': '-1' }, { 'policy-revision': '1.5' },
    ]) assert.throws(() => normalizeTaskOperationCLI({ ...original.parsed,
      flags: { ...original.parsed.flags, ...fields } }), error => error?.code === 'TASK_OPERATION_INPUT_INVALID');
    const proofOnly = normalizeTaskOperationMCP(tool(action), { ...original.input, ownerProof: PROOF });
    assert.equal(owns(proofOnly, 'expectedPolicyRevision'), false);
    const fenceOnly = normalizeTaskOperationMCP(tool(action), { ...original.input, expectedPolicyRevision: null });
    assert.equal(owns(fenceOnly, 'ownerProof'), false);
    assert.equal(fenceOnly.expectedPolicyRevision, null);
  }
});

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-owner-task-')));
  const profile = initializeProject(root, { id: 'owner-task-transport' });
  const settings = taskStoreOptions(profile), handles = [], cleanup = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { errors.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Task proof fixture cleanup failed.');
  });
  const native = openStore({ ...settings, initialize: true, authorize: () => true });
  handles.push(native);
  const taskId = randomUUID();
  native.createTask({ id: taskId, title: 'Retain the task request.', acceptance: 'Read the actual result.' },
    { actor: A, requestId: randomUUID() });
  const task = native.getTask(taskId);
  const calls = { opens: 0, dispatch: [], closes: 0 };
  const observedOpen = (method, refuseProof) => options => {
    calls.opens++;
    const store = openStore(options); handles.push(store);
    return { ...store, [method](...args) {
      calls.dispatch.push([args[0], structuredClone(args[1]), structuredClone(args[2]), args[3]]);
      if (refuseProof) throw new StoreError('PROJECT_OWNER_SIGNATURE_INVALID', 'Caller-contract proof refusal.');
      return store[method](...args);
    }, close() { calls.closes++; return store.close(); } };
  };
  return { root, profile, settings, native, task, calls, observedOpen, cleanup,
    events: () => native.events({ taskId, limit: 1000 }).items };
}
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Paired task proof fixture timed out')), 5000);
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
  const client = new Client({ name: 'owner-task-transport-test', version: '1' }, { capabilities: {} });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally { try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } } }
  });
  await bounded(client.connect(wire));
  return async (action, input) => {
    await bounded(client.callTool({ name: tool(action), arguments: input }));
    const frame = frames.findLast(value => value.result?.content);
    assert.ok(frame?.result?.content);
    assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
    return JSON.parse(frame.result.content[0].text);
  };
}

for (const route of ['CLI registry edit', 'CLI manual comment', 'MCP comment']) for (const supplied of [false, true]) {
  test(route + (supplied ? ' preserves proof/fence through a contract refusal' : ' retains native omission and digest'), async t => {
    const f = fixture(t), action = route.includes('edit') ? 'edit' : 'comment';
    const rawInput = action === 'edit' ? { title: '  Exact new title  ', nextAction: 'Next\nÜ line' }
      : { text: '  Exact "comment" Ü\nline  ', kind: 'note' };
    const input = { taskId: f.task.id, requestId: randomUUID(), expectedRevision: f.task.revision,
      ...(action === 'edit' ? { changes: { title: rawInput.title, next: rawInput.nextAction } } : rawInput),
      ...(supplied ? { ownerProof: PROOF, expectedPolicyRevision: 7 } : {}) };
    const before = f.events(), beforeTask = f.native.getTask(f.task.id);
    const open = f.observedOpen(action === 'edit' ? 'editTask' : 'commentTask', supplied);
    let result;
    if (route.startsWith('CLI')) {
      const args = ['task', action, f.task.id, '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name,
        '--request-id', input.requestId, '--revision', String(input.expectedRevision),
        ...(action === 'edit' ? ['--changes', JSON.stringify(input.changes)] : ['--text', rawInput.text]),
        ...(supplied ? ['--owner-proof', JSON.stringify(PROOF), '--policy-revision', '7'] : [])];
      const response = await runCLI(args, { cwd: f.root,
        env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name }, openStore: open });
      assert.equal(response.exitCode, supplied ? 1 : 0, response.output);
      assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
      result = JSON.parse(response.output);
    } else result = await (await mcp(f, open))(action, input);
    assert.equal(f.calls.opens, 1);
    assert.equal(f.calls.closes, 1);
    assert.equal(f.calls.dispatch.length, 1);
    const [target, delta, context, options] = f.calls.dispatch[0];
    assert.equal(target, f.task.id);
    assert.deepEqual(delta, rawInput);
    assert.deepEqual({ ...context, actor: { ...context.actor, role: context.actor.role ?? null } }, {
      actor: { ...A, role: null }, requestId: input.requestId, expectedRevision: input.expectedRevision,
      ...(supplied ? { ownerProof: PROOF, expectedPolicyRevision: 7 } : {}),
    });
    assert.equal(options.includeOutcome, true);
    if (supplied) {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'PROJECT_OWNER_SIGNATURE_INVALID', JSON.stringify(result));
      assert.equal(result.effect, 'absent');
      assert.notEqual(result.committed, true);
      assert.equal(f.native.getRequest(input.requestId), null);
      assert.deepEqual(f.native.getTask(f.task.id), beforeTask);
      assert.deepEqual(f.events(), before);
    } else {
      assert.equal(result.ok, true, JSON.stringify(result));
      const receipt = f.native.getRequest(input.requestId);
      const originalRequest = { projectId: f.profile.projectId, operation: action, targetId: f.task.id,
        actor: { ...A, role: null }, expectedRevision: input.expectedRevision, assignmentId: null, input: rawInput };
      const originalDigest = createHash('sha256').update(canonicalJSON(originalRequest)).digest('hex');
      assert.equal(receipt.digest, originalDigest);
      assert.equal(f.events().length, before.length + 1);
      const history = readTaskReplay(f.native, input.requestId, f.profile.projectId);
      let matched = 0;
      const replay = matchTaskReplay(history, action, f.task.id, [rawInput], context, {
        onReplayMatch() { matched++; },
      });
      assert.equal(matched, 1);
      assert.deepEqual(replay, { input: rawInput, context });
      const fenceOnlyContext = { ...context, expectedPolicyRevision: 7 };
      const fenceOnlyReplay = matchTaskReplay(history, action, f.task.id, [rawInput], fenceOnlyContext, {
        onReplayMatch() { matched++; },
      });
      assert.equal(matched, 2);
      assert.deepEqual(fenceOnlyReplay, { input: rawInput, context: fenceOnlyContext });
      assert.deepEqual(f.native.getRequest(input.requestId), receipt);
    }
  });
}

// Canonical owner history is a contract fixture: it supplies no native success
// receipt. Stop at onReplayMatch after matching the pinned M03 capture format.
const matchOnly = new Error('Matched historical contract; no owner outcome is supplied.');
function denyCurrentState() { assert.fail('Historical replay must not read current authority, task or run state.'); }
function canonicalOwnerHistory() {
  const input = { text: 'Original comment.', kind: 'note' };
  const context = { actor: A, requestId: 'contract-owner-comment', expectedRevision: 4,
    assignmentId: 'assignment-1', assignmentGeneration: 2, ownerProof: PROOF, expectedPolicyRevision: 7 };
  const request = { projectId: 'contract-owner-project', operation: 'comment', targetId: 'contract-task',
    actor: { ...A, role: null }, expectedRevision: 4, assignmentId: 'assignment-1', assignmentGeneration: 2, input };
  const capture = captureProjectOwnerRequest({ request, requestId: context.requestId,
    expectedPolicyRevision: context.expectedPolicyRevision, proof: context.ownerProof });
  assert.deepEqual(capture.canonicalRequest, { ...request, projectOwner: {
    proofDigest: proofDigest(PROOF), expectedPolicyRevision: 7,
    ownerId: 'fixture-owner', ownerBindingRevision: 1, grantId: null,
  } });
  const fingerprint = { projectId: request.projectId, operation: 'comment', requestId: context.requestId,
    target: { kind: 'task', id: request.targetId }, actorId: A.sessionUuid,
    revision: 5, eventSeq: 17, digest: digest(capture.canonicalRequest) };
  return { context, input, history: { fingerprint, context: {
    expectedRevision: 4, assignmentId: 'assignment-1', assignmentGeneration: 2,
  }, receipt: null, committed: false, store: new Proxy({}, { get: denyCurrentState }) } };
}

test('task replay uses the pinned M03 canonical owner wrapper before any fresh proof check', () => {
  const { history, context, input } = canonicalOwnerHistory();
  const original = structuredClone(history.fingerprint);
  for (const proof of [PROOF, REORDERED_PROOF]) {
    let matched = 0;
    assert.throws(() => matchTaskReplay(history, 'comment', 'contract-task', [input],
      { ...context, ownerProof: proof }, { onReplayMatch(value) {
        matched++;
        assert.deepEqual(value.fingerprint, original);
        assert.equal(value.receipt, null);
        assert.equal(value.committed, false);
        throw matchOnly;
      } }), error => error === matchOnly);
    assert.equal(matched, 1);
  }
  for (const changed of [
    { ...context, ownerProof: { ...PROOF, signature: PROOF.signature + ' changed' } },
    { ...context, expectedPolicyRevision: 8 },
    Object.fromEntries(Object.entries(context).filter(([key]) => key !== 'ownerProof')),
  ]) {
    let matched = 0;
    assert.throws(() => matchTaskReplay(history, 'comment', 'contract-task', [input], changed,
      { onReplayMatch() { matched++; } }), error => error?.code === 'REQUEST_ID_CONFLICT');
    assert.equal(matched, 0);
  }
  assert.deepEqual(history.fingerprint, original);
});

// These are the exact public wait/resume event scalars consumed after
// readTaskReplay's coordinate validation. No inspection or receipt is invented.
function waitResumeHistory(operation, metadata = ABSENT) {
  const context = { actor: A, requestId: 'contract-' + operation, expectedRevision: 4,
    assignmentId: 'assignment-1', assignmentGeneration: 2 };
  const details = { requestId: context.requestId, assignmentBefore: context.assignmentId,
    assignmentGenerationBefore: context.assignmentGeneration,
    ...(operation === 'wait' ? {
      runId: 'original-run', nextAction: 'Observe this original run.',
      requestRunReceiptRefPresent: false, requestRunReceiptRef: null,
      requestReleasePresent: false, requestRelease: null,
    } : {}),
    ...(metadata === ABSENT ? {} : { projectOwner: structuredClone(metadata) }),
  };
  const input = { runId: 'original-run', next: 'Observe this original run.' };
  const fingerprint = { projectId: 'contract-owner-project', operation, requestId: context.requestId,
    target: { kind: 'task', id: 'contract-task' }, actorId: A.sessionUuid,
    revision: 5, eventSeq: 17, digest: digest({ contract: operation, details }) };
  if (metadata !== ABSENT) {
    // Owner history now binds the semantic request. This capture-only fixture
    // has no execution observation and is never passed to fresh authorization.
    const request = { projectId: fingerprint.projectId, operation, targetId: 'contract-task',
      actor: { ...A, role: null }, expectedRevision: 4, assignmentId: 'assignment-1',
      assignmentGeneration: 2, input: {} };
    const capture = captureProjectOwnerRequest({ request, requestId: context.requestId,
      expectedPolicyRevision: metadata?.policyRevision === null ? null : 7, proof: PROOF,
      ...(operation === 'wait' ? { publicInput: input } : {}) });
    fingerprint.digest = digest(capture.canonicalRequest);
  }
  const history = { fingerprint, event: {
    seq: 17, projectId: fingerprint.projectId, taskId: 'contract-task', action: operation,
    beforeRevision: 4, afterRevision: 5, actor: { ...A, role: null }, details,
  }, context: { expectedRevision: 4, assignmentId: 'assignment-1', assignmentGeneration: 2 },
  receipt: null, committed: false, store: new Proxy({}, { get: denyCurrentState }) };
  return { history, context, invoke(extra, onReplayMatch) {
    const requestContext = { ...context, ...extra };
    return operation === 'wait'
      ? replayWaitTask(history, 'contract-task', input, requestContext, { onReplayMatch })
      : replayResumeTask(history, 'contract-task', requestContext, { onReplayMatch });
  } };
}

for (const operation of ['wait', 'resume']) {
  test(operation + ' replay preserves exact historical owner proof/fence presence without a new observation', () => {
    const ownerMetadata = { proofDigest: proofDigest(PROOF), policyRevision: 7,
      authorityKind: 'project_owner', ownerId: 'fixture-owner' };
    const cases = [
      { metadata: ownerMetadata, extra: { ownerProof: PROOF, expectedPolicyRevision: 7 }, matches: true },
      { metadata: ownerMetadata, extra: { ownerProof: REORDERED_PROOF, expectedPolicyRevision: 7 }, matches: true },
      { metadata: ownerMetadata, extra: { ownerProof: { ...PROOF, signature: PROOF.signature + ' changed' },
        expectedPolicyRevision: 7 }, matches: false },
      { metadata: ownerMetadata, extra: { ownerProof: PROOF, expectedPolicyRevision: 8 }, matches: false },
      { metadata: ownerMetadata, extra: { ownerProof: PROOF }, matches: false },
      { metadata: ownerMetadata, extra: { expectedPolicyRevision: 7 }, matches: false },
      { metadata: ABSENT, extra: { ownerProof: PROOF, expectedPolicyRevision: 7 }, matches: false },
      { metadata: ABSENT, extra: {}, matches: true },
      // captureProjectOwnerRequest returns null when proof is absent; a fence
      // alone is forwarded but does not change the old canonical identity.
      { metadata: ABSENT, extra: { expectedPolicyRevision: 7 }, matches: true },
      { metadata: { ...ownerMetadata, policyRevision: null },
        extra: { ownerProof: PROOF, expectedPolicyRevision: null }, matches: true },
      { metadata: { ...ownerMetadata, policyRevision: null }, extra: { ownerProof: PROOF }, matches: false },
    ];
    for (const item of cases) {
      const contract = waitResumeHistory(operation, item.metadata);
      const before = structuredClone(contract.history.event);
      let matched = 0;
      assert.throws(() => contract.invoke(item.extra, evidence => {
        matched++;
        assert.equal(evidence.receipt, null);
        assert.equal(evidence.committed, false);
        assert.deepEqual(evidence.fingerprint, contract.history.fingerprint);
        throw matchOnly;
      }), error => item.matches ? error === matchOnly : error?.code === 'REQUEST_ID_CONFLICT');
      assert.equal(matched, item.matches ? 1 : 0);
      assert.deepEqual(contract.history.event, before);
    }
  });

  test(operation + ' replay leaves malformed historical owner metadata indeterminate', () => {
    for (const metadata of [null, [], {}, { proofDigest: proofDigest(PROOF) },
      { proofDigest: proofDigest(PROOF), policyRevision: 0 },
      { proofDigest: proofDigest(PROOF), policyRevision: '7' },
      { proofDigest: 'A'.repeat(64), policyRevision: 7 },
      { proofDigest: proofDigest(PROOF) + '\n', policyRevision: 7 }]) {
      const contract = waitResumeHistory(operation, metadata);
      let matched = 0;
      assert.throws(() => contract.invoke({ ownerProof: PROOF, expectedPolicyRevision: 7 },
        () => { matched++; }), error => error?.code === 'REQUEST_REPLAY_UNAVAILABLE' &&
          error?.details?.indeterminate === true && error?.details?.dispatched === false);
      assert.equal(matched, 0);
    }
  });
}

test('eventless renew replay binds the original zero renewal counter in the M03 canonical owner request', () => {
  const input = { progress: 'Original renewal.', evidence: 'fixture:original-renewal' };
  const context = { actor: A, requestId: 'contract-eventless-renew', expectedRevision: 4,
    assignmentId: 'assignment-1', assignmentGeneration: 2, expectedRenewalNumber: 0,
    ownerProof: PROOF, expectedPolicyRevision: 7 };
  const request = { projectId: 'contract-owner-project', operation: 'renew', targetId: 'contract-task',
    actor: { ...A, role: null }, expectedRevision: 4, assignmentId: 'assignment-1',
    assignmentGeneration: 2, expectedRenewalNumber: 0, input };
  const capture = captureProjectOwnerRequest({ request, requestId: context.requestId,
    expectedPolicyRevision: 7, proof: PROOF });
  assert.equal(capture.canonicalRequest.expectedRenewalNumber, 0);
  const fingerprint = { projectId: request.projectId, operation: 'renew', requestId: context.requestId,
    target: { kind: 'task', id: request.targetId }, actorId: A.sessionUuid,
    revision: 4, eventSeq: null, digest: digest(capture.canonicalRequest) };
  const history = { fingerprint, event: null, context: {
    expectedRevision: 4, assignmentId: 'assignment-1', assignmentGeneration: 2,
  }, receipt: null, committed: false, store: new Proxy({}, { get: denyCurrentState }) };
  let matched = 0;
  assert.throws(() => matchTaskReplay(history, 'renew', 'contract-task', [input], context, {
    onReplayMatch(value) {
      matched++;
      assert.equal(value.fingerprint.eventSeq, null);
      assert.equal(value.receipt, null);
      throw matchOnly;
    },
  }), error => error === matchOnly);
  assert.equal(matched, 1);
  for (const changed of [
    { ...context, expectedRenewalNumber: 1 },
    Object.fromEntries(Object.entries(context).filter(([key]) => key !== 'expectedRenewalNumber')),
  ]) {
    assert.throws(() => matchTaskReplay(history, 'renew', 'contract-task', [input], changed, {
      onReplayMatch() { matched++; },
    }), error => error?.code === 'REQUEST_ID_CONFLICT');
    assert.equal(matched, 1);
  }
  assert.equal(history.event, null);
});

test('CLI early release preserves owner proof and explicit assignment fences through a contract refusal', async t => {
  const f = fixture(t);
  f.native.claimTask(f.task.id, {}, { actor: A, requestId: randomUUID(), expectedRevision: f.task.revision,
    assignmentId: null, assignmentGeneration: f.task.assignmentGeneration });
  const held = f.native.getTask(f.task.id);
  const beforeTask = structuredClone(held), beforeEvents = f.events();
  const requestId = randomUUID(), reason = '  Exact release reason Ü\nline  ', nextAction = 'Keep the original next action.';
  const response = await runCLI(['task', 'release', held.id, '--project', f.root,
    '--agent-id', A.sessionUuid, '--agent', A.name, '--request-id', requestId,
    '--revision', String(held.revision), '--assignment', held.assignment.id,
    '--generation', String(held.assignmentGeneration), '--reason', reason, '--next', nextAction,
    '--owner-proof', JSON.stringify(PROOF), '--policy-revision', '7'], {
    cwd: f.root, env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name },
    openStore: f.observedOpen('releaseTask', true),
  });
  assert.equal(response.exitCode, 1, response.output);
  assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
  const result = JSON.parse(response.output);
  assert.equal(result.error.code, 'PROJECT_OWNER_SIGNATURE_INVALID', response.output);
  assert.equal(result.effect, 'absent');
  assert.notEqual(result.committed, true);
  assert.equal(f.calls.opens, 1);
  assert.equal(f.calls.closes, 1);
  assert.equal(f.calls.dispatch.length, 1);
  const [target, input, context, options] = f.calls.dispatch[0];
  assert.equal(target, held.id);
  assert.deepEqual(input, { reason, nextAction });
  assert.deepEqual({ ...context, actor: { ...context.actor, role: context.actor.role ?? null } }, {
    actor: { ...A, role: null }, requestId, expectedRevision: held.revision,
    assignmentId: held.assignment.id, assignmentGeneration: held.assignmentGeneration,
    ownerProof: PROOF, expectedPolicyRevision: 7,
  });
  assert.equal(options.includeOutcome, true);
  assert.equal(f.native.getRequest(requestId), null);
  assert.deepEqual(f.native.getTask(held.id), beforeTask);
  assert.deepEqual(f.events(), beforeEvents);
});


function deepCLIProofFixture() {
  const leaf = { value: '  Retained Ü\tvalue  ' };
  let retained = leaf;
  for (let i = 0; i < 6000; i++) retained = [retained];
  // JSON-valid transport proof; this fixture never claims signature authority.
  const proof = { ...PROOF, payload: { ...PROOF.payload, retained } };
  const encoded = canonicalJson(proof, { maxBytes: 65536 });
  assert.ok(Buffer.byteLength(encoded, 'utf8') < 65536);
  return { proof, encoded, leaf };
}

function deepCLIProofLeaf(copy, original) {
  assert.notEqual(copy, original);
  assert.notEqual(copy.payload, original.payload);
  let actual = copy.payload.retained, source = original.payload.retained;
  for (let i = 0; i < 6000; i++) {
    assert.equal(Array.isArray(actual), true);
    assert.equal(actual.length, 1);
    assert.notEqual(actual, source);
    actual = actual[0];
    source = source[0];
  }
  assert.notEqual(actual, source);
  assert.equal(actual.value, source.value);
  return actual;
}

test('deep CLI owner proof preserves all nineteen normalized identities, fences and omissions in CLI and MCP', () => {
  const { proof, encoded, leaf } = deepCLIProofFixture();
  for (const revision of [ABSENT, null, 7]) {
    const extra = { ownerProof: proof, ...(revision === ABSENT ? {} : { expectedPolicyRevision: revision }) };
    const fields = { 'owner-proof': encoded, ...(revision === ABSENT ? {} : { 'policy-revision': String(revision) }) };
    const direct = normalizeTaskOwnerContextCLI(fields, 'comment');
    assert.equal(canonicalJson(direct), canonicalJson(extra));
    assert.equal(owns(direct, 'expectedPolicyRevision'), revision !== ABSENT);
    deepCLIProofLeaf(direct.ownerProof, proof);
    for (const action of Object.keys(samples)) {
      const original = sample(action);
      const normalized = normalizeTaskOperationCLI({
        ...original.parsed, flags: { ...original.parsed.flags, ...fields },
      });
      assert.equal(canonicalJson(normalized), canonicalJson({ operation: action, ...original.input, ...extra }));
      const fromMCP = normalizeTaskOperationMCP(tool(action), { ...original.input, ...extra });
      assert.equal(canonicalJson(fromMCP), canonicalJson(normalized));
      deepCLIProofLeaf(fromMCP.ownerProof, proof);
      const context = taskOperationContext(normalized, A);
      assert.equal(canonicalJson(context), canonicalJson({
        ...original.context, ...extra,
        ...(action === 'wait' ? { ownerPublicInput: { ...samples.wait.input } } : {}),
      }));
      assert.equal(owns(context, 'expectedPolicyRevision'), revision !== ABSENT);
      const copiedLeaf = deepCLIProofLeaf(normalized.ownerProof, proof);
      copiedLeaf.value = 'changed only in the caller copy';
      assert.equal(leaf.value, '  Retained Ü\tvalue  ');
      assert.equal(canonicalJson(proof), encoded);
      const omitted = normalizeTaskOperationCLI(original.parsed);
      assert.equal(owns(omitted, 'ownerProof'), false);
      assert.equal(owns(omitted, 'expectedPolicyRevision'), false);
      assert.equal(canonicalJson(omitted), canonicalJson({ operation: action, ...original.input }));
    }
    assert.equal(canonicalJson(direct), canonicalJson(extra));
  }
});

test('deep CLI owner proof preserves the Store contract refusal without mutation or launch', async t => {
  const f = fixture(t), { proof, encoded, leaf } = deepCLIProofFixture();
  const requestId = randomUUID(), text = '  Preserve the original comment.  ';
  const beforeTask = canonicalJson(f.native.getTask(f.task.id)), beforeEvents = canonicalJson(f.events());
  let captured;
  const open = options => {
    f.calls.opens++;
    const connection = openStore(options);
    let closed = false;
    const close = () => { if (!closed) { connection.close(); closed = true; } };
    f.cleanup.push(close);
    return { ...connection,
      commentTask(target, input, context, outcomeOptions) {
        f.calls.dispatch.push(target);
        captured = { target, input, context, outcomeOptions };
        throw new StoreError('PROJECT_OWNER_SIGNATURE_INVALID', 'Deep proof caller-contract refusal.');
      },
      close() { f.calls.closes++; close(); },
    };
  };
  const response = await runCLI(['task', 'comment', f.task.id, '--project', f.root,
    '--agent-id', A.sessionUuid, '--agent', A.name, '--request-id', requestId,
    '--revision', String(f.task.revision), '--text', text,
    '--owner-proof', encoded, '--policy-revision', '7'], {
    cwd: f.root, env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name }, openStore: open,
  });
  assert.equal(response.exitCode, 1, response.output);
  assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
  const result = JSON.parse(response.output);
  assert.equal(result.error?.code, 'PROJECT_OWNER_SIGNATURE_INVALID', response.output);
  assert.equal(result.effect, 'absent');
  assert.notEqual(result.committed, true);
  assert.equal(f.calls.opens, 1);
  assert.equal(f.calls.closes, 1);
  assert.equal(f.calls.dispatch.length, 1);
  assert.equal(captured.target, f.task.id);
  assert.equal(canonicalJson(captured.input), canonicalJson({ text, kind: 'note' }));
  assert.equal(canonicalJson({ ...captured.context,
    actor: { ...captured.context.actor, role: captured.context.actor.role ?? null } }), canonicalJson({
    actor: { ...A, role: null }, requestId, expectedRevision: f.task.revision,
    ownerProof: proof, expectedPolicyRevision: 7,
  }));
  assert.equal(captured.outcomeOptions.includeOutcome, true);
  assert.equal(owns(captured.context, 'assignmentId'), false);
  assert.equal(owns(captured.context, 'assignmentGeneration'), false);
  const copiedLeaf = deepCLIProofLeaf(captured.context.ownerProof, proof);
  copiedLeaf.value = 'changed captured proof';
  assert.equal(leaf.value, '  Retained Ü\tvalue  ');
  assert.equal(canonicalJson(proof), encoded);
  assert.equal(f.native.getRequest(requestId), null);
  assert.equal(canonicalJson(f.native.getTask(f.task.id)), beforeTask);
  assert.equal(canonicalJson(f.events()), beforeEvents);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
});
