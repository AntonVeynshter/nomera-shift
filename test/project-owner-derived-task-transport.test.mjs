// Caller/capture contract controls, not owner authorization or native success.
// Histories below use the actual semantic capture. Every successful replay stops
// at onReplayMatch before returning a receipt; no current Store/runner is read.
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
import { openStore, StoreError } from '../src/store.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import { captureProjectOwnerRequest } from '../src/project-owner-store.mjs';
import { normalizeTaskOperationCLI, normalizeTaskOperationMCP, taskOperationContext } from '../src/task-operations.mjs';
import { matchTaskReplay, replayWaitTask, replayResumeTask } from '../src/role-join.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  name: '  Derived caller Ü\t  ', role: 'fixture-worker' };
const PROOF = {
  payload: { kind: 'intent', ownerId: 'fixture-owner', ownerBindingRevision: 3,
    expiresAt: '2001-01-01T00:00:00.000Z' },
  signature: 'invalid historical signature; capture/replay must not authorize',
};
const PROJECT = 'derived-contract-project';
const TARGET = 'derived-task';
const RECEIPT = '.nomera-shift/operations/original-run/reservation.json';
const PUBLIC = { runId: 'original-run', next: '  Continue\tthis original run.\n  ' };
const MATCH_ONLY = new Error('Stop after historical identity matched.');
const owns = (value, key) => Object.hasOwn(value, key);
const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');

function normalized(operation, input = {}, extra = {}) {
  return normalizeTaskOperationMCP('shift_tasks_' + operation, {
    taskId: TARGET, requestId: 'original-' + operation, expectedRevision: 9,
    assignmentId: 'original-assignment', assignmentGeneration: 4,
    ownerProof: PROOF, expectedPolicyRevision: 7, ...input, ...extra,
  });
}
function requestFor(operation, context, input) {
  return { projectId: PROJECT, operation, targetId: TARGET,
    actor: { ...context.actor, role: context.actor.role ?? null },
    expectedRevision: context.expectedRevision, assignmentId: context.assignmentId,
    assignmentGeneration: context.assignmentGeneration, input };
}
function fullInspection(publicInput = PUBLIC) {
  return { runId: publicInput.runId, attemptId: 'original-attempt',
    resourceId: 'fixture-resource', receiptRef: publicInput.receiptRef ?? RECEIPT,
    instance: { pid: 1234, startTime: 'fixture-original-start' }, shiftVersion: 'fixture-version',
    state: 'succeeded', observedAt: '2020-01-01T00:00:00.000Z',
    observationRef: 'details:original-observation' };
}
function historyFor(operation, publicInput = PUBLIC) {
  const input = structuredClone(publicInput);
  const context = taskOperationContext(normalized(operation, operation === 'wait' ? input : {}), ACTOR);
  const inspection = fullInspection(input);
  const run = Object.fromEntries(['runId', 'attemptId', 'resourceId', 'receiptRef', 'instance', 'shiftVersion']
    .map(key => [key, inspection[key]]));
  const executionInput = operation === 'wait'
    ? { run, nextAction: input.next, release: Boolean(input.release), inspection }
    : { inspection };
  const request = requestFor(operation, context, executionInput);
  const capture = captureProjectOwnerRequest({ request, requestId: context.requestId,
    expectedPolicyRevision: context.expectedPolicyRevision, proof: context.ownerProof,
    ...(operation === 'wait' ? { publicInput: input } : {}) });
  const fingerprint = { projectId: PROJECT, operation, requestId: context.requestId,
    target: { kind: 'task', id: TARGET }, actorId: ACTOR.sessionUuid,
    revision: 10, eventSeq: 27, digest: digest(capture.canonicalRequest) };
  const details = { requestId: context.requestId, assignmentBefore: context.assignmentId,
    assignmentGenerationBefore: context.assignmentGeneration,
    projectOwner: { proofDigest: capture.proofDigest, policyRevision: 7,
      ownerId: PROOF.payload.ownerId, ownerBindingRevision: 3, authorityKind: 'project_owner' },
    observation: structuredClone(inspection),
    ...(operation === 'wait' ? {
      runId: input.runId, nextAction: input.next,
      // Existing native facts describe the enriched execution, not optional
      // public-field presence. Owner replay must use the semantic digest.
      requestRunReceiptRefPresent: true, requestRunReceiptRef: inspection.receiptRef,
      requestReleasePresent: true, requestRelease: Boolean(input.release),
    } : {}),
  };
  const history = { fingerprint, event: { seq: 27, projectId: PROJECT, taskId: TARGET,
    action: operation, beforeRevision: 9, afterRevision: 10, actor: { ...ACTOR }, details },
    context: { expectedRevision: 9, assignmentId: context.assignmentId, assignmentGeneration: 4 },
    receipt: null, committed: false,
    store: new Proxy({}, { get(_target, key) {
      throw new Error('Replay must not read current Store or authority: ' + String(key));
    } }),
  };
  return { operation, publicInput: input, context, request, capture, history };
}
function invoke(fixture, input, context, onReplayMatch) {
  return fixture.operation === 'wait'
    ? replayWaitTask(fixture.history, TARGET, input, context, { onReplayMatch })
    : replayResumeTask(fixture.history, TARGET, context, { onReplayMatch });
}
function assertMatch(fixture, input = fixture.publicInput, context = fixture.context) {
  let matches = 0;
  const before = structuredClone(fixture.history.event);
  assert.throws(() => invoke(fixture, input, context, facts => {
    matches++;
    assert.equal(facts.receipt, null);
    assert.equal(facts.committed, false);
    assert.deepEqual(facts.fingerprint, fixture.history.fingerprint);
    throw MATCH_ONLY;
  }), error => error === MATCH_ONLY);
  assert.equal(matches, 1);
  assert.deepEqual(fixture.history.event, before);
}
function assertRefusal(fixture, input = fixture.publicInput, context = fixture.context,
  code = 'REQUEST_ID_CONFLICT') {
  let matches = 0;
  assert.throws(() => invoke(fixture, input, context, () => {
    matches++;
    throw MATCH_ONLY;
  }), error => error?.code === code);
  assert.equal(matches, 0);
}

test('owner wait context snapshots only normalized public fields before enrichment', () => {
  for (const optional of [{}, { receiptRef: RECEIPT }, { release: false },
    { receiptRef: RECEIPT, release: true }]) {
    const publicInput = { ...PUBLIC, ...optional };
    const input = normalized('wait', publicInput);
    const before = structuredClone(input);
    const context = taskOperationContext(input, ACTOR);
    assert.deepEqual(context.ownerPublicInput, publicInput);
    assert.equal(Object.isFrozen(context.ownerPublicInput), true);
    assert.deepEqual(input, before);
    input.runId = 'later-run';
    input.next = 'Later next.';
    input.receiptRef = 'later-receipt';
    input.release = !optional.release;
    assert.deepEqual(context.ownerPublicInput, publicInput);
  }
});

test('CLI wait omission and MCP explicit false preserve their distinct public identities', () => {
  const parsed = { positional: ['task', 'wait', TARGET], flags: {
    'request-id': 'original-wait', revision: '9', assignment: 'original-assignment',
    generation: '4', run: PUBLIC.runId, next: PUBLIC.next,
    'owner-proof': JSON.stringify(PROOF), 'policy-revision': '7',
  } };
  const cliInput = normalizeTaskOperationCLI(parsed);
  const cliContext = taskOperationContext(cliInput, ACTOR);
  assert.deepEqual(cliContext.ownerPublicInput, PUBLIC);
  assert.equal(owns(cliContext.ownerPublicInput, 'release'), false);
  assert.equal(owns(cliContext.ownerPublicInput, 'receiptRef'), false);
  const mcpContext = taskOperationContext(normalized('wait', { ...PUBLIC, release: false }), ACTOR);
  assert.deepEqual(mcpContext.ownerPublicInput, { ...PUBLIC, release: false });
  assert.notEqual(digest(cliContext.ownerPublicInput), digest(mcpContext.ownerPublicInput));
});

test('ownerPublicInput is internal and cannot be supplied through the closed task DTO', () => {
  assert.throws(() => normalized('wait', PUBLIC, { ownerPublicInput: { ...PUBLIC, release: true } }),
    error => error?.code === 'TASK_OPERATION_INPUT_INVALID');
  assert.throws(() => normalized('resume', {}, { ownerPublicInput: {} }),
    error => error?.code === 'TASK_OPERATION_INPUT_INVALID');
});

test('no-proof wait and owner resume retain their existing context shape', () => {
  const ordinary = normalized('wait', PUBLIC);
  delete ordinary.ownerProof;
  const context = taskOperationContext(ordinary, ACTOR);
  assert.equal(owns(context, 'ownerPublicInput'), false);
  assert.equal(context.expectedPolicyRevision, 7);
  assert.equal(captureProjectOwnerRequest({ request: requestFor('wait', context, { original: 'bytes' }),
    requestId: context.requestId, expectedPolicyRevision: 7 }), null);
  const resume = taskOperationContext(normalized('resume'), ACTOR);
  assert.equal(owns(resume, 'ownerPublicInput'), false);
  assert.deepEqual(resume.ownerProof, PROOF);
});

for (const optional of [{}, { receiptRef: RECEIPT }, { release: false },
  { receiptRef: RECEIPT, release: true }]) {
  test('owner wait matches exact original public presence ' + JSON.stringify(optional), () => {
    const fixture = historyFor('wait', { ...PUBLIC, ...optional });
    assertMatch(fixture);
    // Key ordering is not a different JSON proof.
    const reordered = { signature: PROOF.signature, payload: {
      expiresAt: PROOF.payload.expiresAt, ownerBindingRevision: 3,
      ownerId: PROOF.payload.ownerId, kind: 'intent',
    } };
    assertMatch(fixture, fixture.publicInput, { ...fixture.context, ownerProof: reordered });
  });
}

test('owner wait rejects changed values and optional presence before replay publication', () => {
  const omitted = historyFor('wait');
  for (const changed of [
    { ...PUBLIC, runId: 'different-run' }, { ...PUBLIC, next: 'Different next.' },
    { ...PUBLIC, receiptRef: RECEIPT }, { ...PUBLIC, release: false },
  ]) {
    // Even a stale internal context cannot mask changed actual public operands.
    assertRefusal(omitted, changed, omitted.context);
  }
  const explicit = historyFor('wait', { ...PUBLIC, receiptRef: RECEIPT, release: false });
  for (const changed of [
    { ...PUBLIC, release: false }, { ...PUBLIC, receiptRef: RECEIPT },
    { ...PUBLIC, receiptRef: RECEIPT + '.changed', release: false },
    { ...PUBLIC, receiptRef: RECEIPT, release: true },
  ]) assertRefusal(explicit, changed);
});

test('semantic wait capture ignores only derived observations and matcher forwards publicInput', () => {
  const fixture = historyFor('wait');
  const later = structuredClone(fixture.request);
  later.input.inspection.observedAt = '2040-01-01T00:00:00.000Z';
  later.input.inspection.observationRef = 'details:different-observation';
  const captured = captureProjectOwnerRequest({ request: later,
    requestId: fixture.context.requestId, expectedPolicyRevision: 7, proof: PROOF,
    publicInput: fixture.publicInput });
  assert.equal(digest(captured.canonicalRequest), fixture.history.fingerprint.digest);
  assert.notDeepEqual(captured.executionRequest.input, fixture.capture.executionRequest.input);
  let matched = 0;
  assert.throws(() => matchTaskReplay(fixture.history, 'wait', TARGET, [later.input],
    fixture.context, { onReplayMatch() { matched++; throw MATCH_ONLY; } }),
  error => error === MATCH_ONLY);
  assert.equal(matched, 1);
});

for (const operation of ['wait', 'resume']) {
  test(operation + ' semantic replay rejects a different canonical digest despite matching owner metadata', () => {
    const fixture = historyFor(operation);
    fixture.history.fingerprint.digest = '0'.repeat(64);
    assertRefusal(fixture);
  });

  test(operation + ' replay keeps original actor, request and task/policy fences exact', () => {
    const fixture = historyFor(operation);
    const withoutProof = { ...fixture.context };
    delete withoutProof.ownerProof;
    for (const changed of [
      { ...fixture.context, actor: { ...ACTOR, name: ACTOR.name + ' changed' } },
      { ...fixture.context, actor: { ...ACTOR, role: 'different-role' } },
      { ...fixture.context, requestId: 'different-request' },
      { ...fixture.context, expectedRevision: 10 },
      { ...fixture.context, assignmentId: 'different-assignment' },
      { ...fixture.context, assignmentGeneration: 5 },
      { ...fixture.context, expectedPolicyRevision: 8 },
      { ...fixture.context, ownerProof: { ...PROOF, signature: PROOF.signature + ' changed' } },
      withoutProof,
    ]) assertRefusal(fixture, fixture.publicInput, changed);
  });

  test(operation + ' malformed retained owner metadata remains indeterminate before publication', () => {
    for (const metadata of [null, {}, { proofDigest: fixtureProofDigest(), policyRevision: 0 },
      { proofDigest: fixtureProofDigest() + '\n', policyRevision: 7 }]) {
      const fixture = historyFor(operation);
      fixture.history.event.details.projectOwner = metadata;
      let matched = 0;
      assert.throws(() => invoke(fixture, fixture.publicInput, fixture.context, () => {
        matched++;
        throw MATCH_ONLY;
      }), error => error?.code === 'REQUEST_REPLAY_UNAVAILABLE' &&
        error?.details?.indeterminate === true && error?.details?.dispatched === false);
      assert.equal(matched, 0);
    }
  });
}
function fixtureProofDigest() {
  return createHash('sha256').update(canonicalJson(PROOF, { maxBytes: 65536 })).digest('hex');
}

test('owner resume matches {} without reading or reconstructing the old inspection', () => {
  const fixture = historyFor('resume');
  assert.deepEqual(fixture.capture.canonicalRequest.input, {});
  assertMatch(fixture);
  const later = structuredClone(fixture.request);
  later.input.inspection.observedAt = '2040-01-01T00:00:00.000Z';
  later.input.inspection.observationRef = 'details:new-inspection';
  const captured = captureProjectOwnerRequest({ request: later,
    requestId: fixture.context.requestId, expectedPolicyRevision: 7, proof: PROOF });
  assert.equal(digest(captured.canonicalRequest), fixture.history.fingerprint.digest);
  assert.notDeepEqual(captured.executionRequest, fixture.capture.executionRequest);
  assertRefusal(fixture, fixture.publicInput, { ...fixture.context, ownerPublicInput: {} },
    'PROJECT_OWNER_INPUT_INVALID');
});

test('legacy wait still accepts omitted public receipt and false default with a lone policy fence', () => {
  const fixture = historyFor('wait');
  delete fixture.history.event.details.projectOwner;
  const context = { ...fixture.context };
  delete context.ownerProof;
  delete context.ownerPublicInput;
  // A pre-owner legacy digest is not a semantic owner digest. Preserve its
  // original event-scalar replay path and absence semantics.
  fixture.history.fingerprint.digest = digest(fixture.request);
  assertMatch(fixture, PUBLIC, context);
  assertMatch(fixture, { ...PUBLIC, receiptRef: RECEIPT, release: false }, context);
  assertRefusal(fixture, { ...PUBLIC, release: true }, context);
});

test('expired owner replay uses the original lookup only after exact semantic matching', () => {
  const fixture = historyFor('wait');
  fixture.history.committed = true;
  const lookupOnly = new Error('Stop at the existing expired receipt lookup.');
  const calls = [];
  fixture.history.store = { getRequest(...args) { calls.push(args); throw lookupOnly; } };
  let matched = 0;
  assert.throws(() => invoke(fixture, PUBLIC, fixture.context, () => { matched++; }),
    error => error === lookupOnly);
  assert.equal(matched, 1);
  assert.deepEqual(calls, [[fixture.context.requestId,
    { expectedDigest: fixture.history.fingerprint.digest }]]);
  assertRefusal(fixture, { ...PUBLIC, receiptRef: RECEIPT });
  assert.equal(calls.length, 1);
});


// These public routes use real native task setup, then an explicit Store refusal.
// The injected inspector is a caller-contract observation, not native provenance;
// no proof is sent to a baseline Store that might ignore it or report success.
const PUBLIC_ACTOR = { sessionUuid: ACTOR.sessionUuid, name: 'Derived public caller' };
function publicFixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-owner-derived-task-')));
  const profile = initializeProject(root, { id: 'owner-derived-public' });
  const handles = [], cleanup = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { errors.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Derived caller fixture cleanup failed.');
  });
  const native = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  handles.push(native);
  const id = randomUUID();
  native.createTask({ id, title: 'Observe the original run.', acceptance: 'Read the existing run.' },
    { actor: PUBLIC_ACTOR, requestId: randomUUID() });
  const created = native.getTask(id);
  native.claimTask(id, {}, { actor: PUBLIC_ACTOR, requestId: randomUUID(),
    expectedRevision: created.revision, assignmentId: null,
    assignmentGeneration: created.assignmentGeneration });
  const task = native.getTask(id);
  const calls = { open: 0, close: 0, inspect: [], wait: [], frozen: [] };
  const inspection = fullInspection();
  const observedOpen = options => {
    calls.open++;
    const store = openStore(options);
    handles.push(store);
    return { ...store,
      waitTask(...args) {
        calls.wait.push([args[0], structuredClone(args[1]), structuredClone(args[2]), args[3]]);
        calls.frozen.push(Object.isFrozen(args[2].ownerPublicInput));
        throw new StoreError('PROJECT_OWNER_SIGNATURE_INVALID', 'Explicit caller-contract proof refusal.');
      },
      close() { calls.close++; return store.close(); },
    };
  };
  const inspect = async (_profile, currentTask, options) => {
    calls.inspect.push({ taskId: currentTask.id, runId: options.runId, receiptRef: options.receiptRef });
    return structuredClone(inspection);
  };
  return { root, profile, native, task, calls, inspection, observedOpen, inspect, cleanup,
    events: () => native.events({ taskId: id, limit: 1000 }).items };
}
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Derived public caller fixture timed out.')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}
async function mcpWait(fixture, input) {
  const server = createCallerBoundServer({ projectPath: fixture.root, actor: { ...PUBLIC_ACTOR },
    env: {}, taskStore: fixture.observedOpen, taskInspector: fixture.inspect,
    taskLaunch() { assert.fail('Wait must not launch a process.'); } });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'owner-derived-task-transport', version: '1' }, { capabilities: {} });
  const serving = await serveStdio(() => server, { transport: serverWire });
  fixture.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  await bounded(client.callTool({ name: 'shift_tasks_wait', arguments: input }));
  const frame = frames.findLast(value => value.result?.content);
  assert.ok(frame?.result?.content);
  assert.ok(Buffer.byteLength(JSON.stringify(frame), 'utf8') <= 2048);
  return JSON.parse(frame.result.content[0].text);
}

for (const scenario of [
  { name: 'CLI omitted receipt/release', route: 'cli', optional: {} },
  { name: 'CLI explicit receipt/release', route: 'cli', optional: { receiptRef: RECEIPT, release: true } },
  { name: 'MCP omitted receipt and explicit false', route: 'mcp', optional: { release: false } },
]) {
  test(scenario.name + ' reaches the real caller boundary with an exact owner public snapshot', async t => {
    const f = publicFixture(t);
    const taskBefore = structuredClone(f.task), eventsBefore = f.events();
    const publicInput = { ...PUBLIC, ...scenario.optional };
    const input = { taskId: f.task.id, requestId: randomUUID(),
      expectedRevision: f.task.revision, assignmentId: f.task.assignment.id,
      assignmentGeneration: f.task.assignmentGeneration,
      ownerProof: PROOF, expectedPolicyRevision: 7, ...publicInput };
    let result;
    if (scenario.route === 'cli') {
      const response = await runCLI(['task', 'wait', f.task.id, '--project', f.root,
        '--agent-id', PUBLIC_ACTOR.sessionUuid, '--agent', PUBLIC_ACTOR.name,
        '--request-id', input.requestId, '--revision', String(input.expectedRevision),
        '--assignment', input.assignmentId, '--generation', String(input.assignmentGeneration),
        '--run', publicInput.runId, '--next', publicInput.next,
        ...(owns(publicInput, 'receiptRef') ? ['--receipt', publicInput.receiptRef] : []),
        ...(publicInput.release ? ['--release'] : []),
        '--owner-proof', JSON.stringify(PROOF), '--policy-revision', '7'], {
        cwd: f.root, env: {}, openStore: f.observedOpen, inspect: f.inspect,
        launch() { assert.fail('Wait must not launch a process.'); },
      });
      assert.equal(response.exitCode, 1, response.output);
      assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
      result = JSON.parse(response.output);
    } else result = await mcpWait(f, input);
    assert.equal(result.error?.code, 'PROJECT_OWNER_SIGNATURE_INVALID', JSON.stringify(result));
    assert.equal(result.effect, 'absent');
    assert.notEqual(result.committed, true);
    assert.equal(f.calls.open, 1);
    assert.equal(f.calls.close, 1);
    assert.equal(f.calls.inspect.length, 1);
    assert.deepEqual(f.calls.inspect[0], { taskId: f.task.id,
      runId: PUBLIC.runId, receiptRef: publicInput.receiptRef });
    assert.equal(f.calls.wait.length, 1);
    assert.deepEqual(f.calls.frozen, [true]);
    const [target, execution, context, options] = f.calls.wait[0];
    assert.equal(target, f.task.id);
    assert.deepEqual(context.ownerPublicInput, publicInput);
    assert.deepEqual(context.ownerProof, PROOF);
    assert.equal(context.expectedPolicyRevision, 7);
    assert.deepEqual({ ...context, actor: { ...context.actor, role: context.actor.role ?? null } }, {
      actor: { ...PUBLIC_ACTOR, role: null }, requestId: input.requestId,
      expectedRevision: input.expectedRevision, assignmentId: input.assignmentId,
      assignmentGeneration: input.assignmentGeneration,
      ownerProof: PROOF, expectedPolicyRevision: 7, ownerPublicInput: publicInput,
    });
    assert.equal(execution.nextAction, PUBLIC.next);
    assert.equal(execution.release, Boolean(publicInput.release));
    assert.deepEqual(execution.inspection, f.inspection);
    assert.equal(execution.run.receiptRef, RECEIPT);
    assert.equal(owns(execution, 'ownerPublicInput'), false);
    assert.equal(options.includeOutcome, true);
    assert.equal(f.native.getRequest(input.requestId), null);
    assert.deepEqual(f.native.getTask(f.task.id), taskBefore);
    assert.deepEqual(f.events(), eventsBefore);
  });
}
