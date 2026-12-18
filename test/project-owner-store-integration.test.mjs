import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { authorizeTaskOperation } from '../src/task-operations.mjs';
// Store owner integration cases for the existing combined source/test route.
// Requires the coherent owner Store source, including the policy-event audit seam.
// Uses public Store methods and generated test keys; no SQLite/private test helpers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const PROJECT = 'owner-store-integration', NOW = 2_000_000_000_000;
const LEASE = 60_000, PROOF_MS = 300_000, AUTHORITY = 'policy-administrator';
const OWNER = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Actual owner', role: null };
const REGISTRAR = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Actual registrar', role: null };
const EXECUTOR = { sessionUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Actual executor', role: null };
const OTHER = { sessionUuid: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Other executor', role: null };
const role = (id, extra = {}) => ({ id, title: id, capacity: id === AUTHORITY ? 1 : 4,
  criticality: 'normal', scope: 'project', resource: null, ...extra });
const ROLES = [role(AUTHORITY), role('work')];
const canonical = value => canonicalJson(value, { maxBytes: 64 * 1024 });
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const taskContext = (actor, task, requestId = randomUUID()) => ({ actor, requestId,
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration });

function fixture(t, { trustedBootstrap = true } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-owner-store-')));
  const handles = [];
  t.after(() => {
    const failures = [];
    for (const handle of handles.reverse()) try { handle.close(); } catch (error) { failures.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owner Store fixture cleanup failed.');
  });
  const profile = initializeProject(root, { id: PROJECT });
  const settings = taskStoreOptions(profile);
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  let now = NOW, authorization = () => true;
  const options = { ...settings, now: () => now, leaseMs: LEASE,
    authorize: input => authorization(input),
    rolePolicyAuthority: { roleIds: [AUTHORITY] },
    rolePolicies: Object.fromEntries(ROLES.map(value => [value.id, value])),
    ...(trustedBootstrap ? { projectOwnerBootstrap: {
      projectId: PROJECT, ownerId: OWNER.sessionUuid, publicKey, registrarActorId: REGISTRAR.sessionUuid,
    } } : {}) };
  const open = extra => {
    const handle = openStore({ ...options, ...extra }); handles.push(handle); return handle;
  };
  const store = open({ initialize: true });
  const create = (actor = REGISTRAR, roleId = 'work') => {
    const id = randomUUID();
    const result = store.createTask({ id, role: roleId, title: 'Independent owner Store task',
      acceptance: 'Keep actual task ownership and durable evidence.' }, { actor, requestId: randomUUID() });
    assert.deepEqual(result.target, { kind: 'task', id });
    return store.getTask(id);
  };
  const claim = (task, actor) => {
    store.claimTask(task.id, {}, taskContext(actor, task));
    return store.getTask(task.id);
  };
  const registrarTask = claim(create(REGISTRAR, AUTHORITY), REGISTRAR);
  const seed = store.updateRolePolicy({ upsert: ROLES, remove: [] },
    { actor: REGISTRAR, requestId: randomUUID(), expectedPolicyRevision: null });
  assert.equal(store.getRolePolicy().header.revision, 1);
  return { root, store, open, create, claim, registrarTask, seed, keys, publicKey,
    now: () => now, setNow: value => { now = value; },
    setAuthorize: callback => { authorization = callback; },
    revision: () => store.getRolePolicy({ roleIds: [] }).header?.revision ?? null,
    events: () => store.events({ limit: 1000 }).items,
  };
}

function detached(f, kind, fields, expiresAtMs = f.now() + PROOF_MS, privateKey = f.keys.privateKey) {
  const payload = { domain: 'shift.project-owner', version: 1, kind,
    notBeforeMs: f.now() - 1, expiresAtMs, ...fields };
  return { payload, signature: sign(null, Buffer.from(canonical(payload), 'utf8'), privateKey).toString('base64url') };
}

function intentForTask(f, actor, task, input, overrides = {}) {
  const { operation = 'edit', requestId = randomUUID(), expectedPolicyRevision = f.revision(),
    assignmentId = task.assignment?.id ?? null, assignmentGeneration = task.assignmentGeneration } = overrides;
  return { projectId: PROJECT, actor, requestId, operation, expectedPolicyRevision,
    operands: { targetId: task.id, expectedRevision: task.revision, assignmentId, assignmentGeneration, input } };
}

function intentForPolicy(f, input) {
  return { projectId: PROJECT, actor: OWNER, requestId: randomUUID(), operation: 'role_policy_update',
    expectedPolicyRevision: f.revision(), operands: { input } };
}

function ownerProof(f, intent, expiresAtMs) {
  return detached(f, 'intent', { ownerId: OWNER.sessionUuid, ownerBindingRevision: 1, intent }, expiresAtMs);
}

function context(intent, proof) {
  const result = { actor: intent.actor, requestId: intent.requestId,
    expectedPolicyRevision: intent.expectedPolicyRevision, ownerProof: proof };
  if (intent.operation !== 'role_policy_update') {
    Object.assign(result, { expectedRevision: intent.operands.expectedRevision,
      assignmentId: intent.operands.assignmentId, assignmentGeneration: intent.operands.assignmentGeneration });
  }
  return result;
}

function policyEvent(f, result, proof, actor) {
  const event = f.events().find(value => value.details.requestId === result.requestId);
  assert.ok(event);
  assert.equal(event.action, 'role_policy_update');
  assert.deepEqual(event.actor, actor);
  assert.equal(event.details.requestSeedCompatible, false);
  assert.deepEqual(event.details.projectOwner, event.details.authority);
  assert.equal(event.details.projectOwner.proofDigest, digest(proof));
  assert.equal(event.details.projectOwner.executorId, actor.sessionUuid);
  assert.equal(event.details.projectOwner.ownerId, OWNER.sessionUuid);
  return event;
}

function bootstrap(f) {
  const requestId = randomUUID(), expectedPolicyRevision = f.revision();
  const input = { projectOwner: { action: 'bootstrap' } };
  const proof = detached(f, 'bootstrap', { projectId: PROJECT, ownerId: OWNER.sessionUuid,
    registrarActorId: REGISTRAR.sessionUuid, requestId, expectedPolicyRevision, publicKey: f.publicKey });
  const ctx = { actor: REGISTRAR, requestId, expectedPolicyRevision, ownerProof: proof };
  return { input, proof, ctx, result: f.store.updateRolePolicy(input, ctx) };
}

function configured(t) { const f = fixture(t); bootstrap(f); return f; }

function ownerPolicy(f, input) {
  const intent = intentForPolicy(f, input), proof = ownerProof(f, intent);
  const result = f.store.updateRolePolicy(input, context(intent, proof));
  policyEvent(f, result, proof, OWNER);
  assert.equal(f.revision(), intent.expectedPolicyRevision + 1);
  return { intent, proof, result };
}

function registerGrant(f, operations) {
  const grantProof = detached(f, 'grant', { projectId: PROJECT, ownerId: OWNER.sessionUuid,
    ownerBindingRevision: 1, grantId: randomUUID(), granteeId: EXECUTOR.sessionUuid, operations });
  const registration = ownerPolicy(f, { projectOwner: { action: 'grant', grantProof } });
  const event = policyEvent(f, registration.result, registration.proof, OWNER);
  assert.notEqual(event.details.projectOwner.proofDigest, digest(grantProof),
    'Policy audit binds the outer execution proof, not the grant definition being registered.');
  const stored = f.store.getRolePolicy().header.projectOwner.grants.find(value =>
    value.grantId === grantProof.payload.grantId);
  assert.deepEqual(stored, { projectId: PROJECT, grantId: grantProof.payload.grantId,
    revision: 1, status: 'active', proof: grantProof });
  return { grantProof, registration };
}

function unchanged(f, requestId, tasks, attempt, code) {
  const before = { policy: f.store.getRolePolicy(), events: f.events(),
    tasks: tasks.map(task => f.store.getTask(task.id)) };
  let caught;
  assert.throws(() => { try { attempt(); } catch (error) { caught = error; throw error; } },
    code === undefined ? undefined : { code });
  assert.deepEqual(f.store.getRolePolicy(), before.policy);
  assert.deepEqual(f.events(), before.events);
  assert.deepEqual(tasks.map(task => f.store.getTask(task.id)), before.tasks);
  assert.equal(f.store.getRequest(requestId), null);
  const evidence = f.store.getRequestEvidence(requestId);
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.committed, null);
  return caught;
}

function taskAudit(f, result, intent, proof, delegated = false) {
  const event = f.events().find(value => value.details.requestId === intent.requestId);
  assert.ok(event);
  assert.deepEqual(event.actor, intent.actor);
  assert.deepEqual(event.details.projectOwner, {
    authorityKind: delegated ? 'project_owner_delegation' : 'project_owner',
    ownerId: OWNER.sessionUuid, ownerBindingRevision: 1, executorId: intent.actor.sessionUuid,
    policyRevision: intent.expectedPolicyRevision, proofDigest: digest(proof), intentDigest: digest(intent),
    ...(delegated ? { grantId: proof.payload.grantId, grantRevision: 1 } : {}),
  });
  const request = { projectId: PROJECT, operation: intent.operation, actor: intent.actor, ...intent.operands,
    projectOwner: { proofDigest: digest(proof), expectedPolicyRevision: intent.expectedPolicyRevision,
      ownerId: OWNER.sessionUuid, ownerBindingRevision: 1,
      grantId: delegated ? proof.payload.grantId : null } };
  const expectedDigest = createHash('sha256').update(canonicalJSON(request)).digest('hex');
  assert.equal(result.digest, expectedDigest);
  assert.deepEqual(f.store.getRequest(intent.requestId).result, result);
}

test('trusted bootstrap persists the owner while preserving the real registrar, catalogue and audit', t => {
  const f = fixture(t), before = f.store.getRolePolicy();
  const seededEvent = f.events().find(value => value.details.requestId === f.seed.requestId);
  assert.equal(Object.hasOwn(seededEvent.details, 'projectOwner'), false);
  const boot = bootstrap(f), current = f.store.getRolePolicy();
  assert.equal(current.header.revision, before.header.revision + 1);
  assert.deepEqual(current.roles, before.roles);
  assert.deepEqual(current.header.coordinatorSessionUuids, before.header.coordinatorSessionUuids);
  assert.deepEqual(current.header.preparationClaimRoleIds, before.header.preparationClaimRoleIds);
  assert.deepEqual(current.header.projectOwner, { version: 1, binding: {
    projectId: PROJECT, ownerId: OWNER.sessionUuid, publicKey: f.publicKey, revision: 1, status: 'active',
  }, grants: [] });
  assert.equal(current.roles.some(value => value.id === 'project.owner'), false);
  assert.deepEqual(f.store.getTask(f.registrarTask.id), f.registrarTask);
  const event = policyEvent(f, boot.result, boot.proof, REGISTRAR);
  assert.equal(event.details.authority.authorityKind, 'project_owner_bootstrap');
  assert.equal(event.details.authority.ownerOperation, 'bootstrap');
  assert.equal(event.details.authority.policyRevision, boot.ctx.expectedPolicyRevision);
  const receipt = f.store.getRequest(boot.ctx.requestId);
  const expectedRequest = { projectId: PROJECT, operation: 'role_policy_update', actor: REGISTRAR,
    expectedPolicyRevision: boot.ctx.expectedPolicyRevision, input: boot.input,
    projectOwner: { proofDigest: digest(boot.proof), expectedPolicyRevision: boot.ctx.expectedPolicyRevision,
      ownerId: OWNER.sessionUuid, ownerBindingRevision: 1, grantId: null } };
  assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON(expectedRequest)).digest('hex'));
  f.store.close();
  const reopened = f.open({ initialize: false, projectOwnerBootstrap: undefined });
  assert.deepEqual(reopened.getRolePolicy(), current);
  assert.deepEqual(reopened.getRequest(boot.ctx.requestId), receipt);
  assert.deepEqual(reopened.getTask(f.registrarTask.id), f.registrarTask);
});

test('a direct exact owner task action retains owner, executor and canonical request evidence', t => {
  const f = configured(t), task = f.create(), input = { title: 'Exact owner edit' };
  f.setAuthorize(() => undefined);
  const intent = intentForTask(f, OWNER, task, input), proof = ownerProof(f, intent);
  unchanged(f, intent.requestId, [task], () =>
    f.store.editTask(task.id, { title: 'Substituted edit' }, context(intent, proof)), 'PROJECT_OWNER_PROOF_MISMATCH');
  const result = f.store.editTask(task.id, input, context(intent, proof));
  const after = f.store.getTask(task.id);
  assert.equal(after.title, input.title);
  assert.equal(after.revision, task.revision + 1);
  assert.deepEqual(after.assignment, task.assignment);
  taskAudit(f, result, intent, proof);
});

test('a registered grant admits only the exact grantee identity, request ID and original operands', t => {
  const f = configured(t), task = f.create(), input = { title: 'Exact delegated edit' };
  const intent = intentForTask(f, EXECUTOR, task, input, { expectedPolicyRevision: f.revision() + 1 });
  f.setAuthorize(() => undefined);
  const { grantProof } = registerGrant(f, [intent]);
  for (const actor of [OTHER, { ...EXECUTOR, name: 'Changed executor name' }]) {
    unchanged(f, intent.requestId, [task], () =>
      f.store.editTask(task.id, input, { ...context(intent, grantProof), actor }), 'PROJECT_OWNER_PROOF_MISMATCH');
  }
  const otherRequestId = randomUUID();
  unchanged(f, otherRequestId, [task], () => f.store.editTask(task.id, input,
    { ...context(intent, grantProof), requestId: otherRequestId }), 'PROJECT_OWNER_PROOF_MISMATCH');
  unchanged(f, intent.requestId, [task], () => f.store.editTask(task.id,
    { title: input.title, reason: 'Unenumerated operand' }, context(intent, grantProof)), 'PROJECT_OWNER_PROOF_MISMATCH');
  const result = f.store.editTask(task.id, input, context(intent, grantProof));
  assert.equal(f.store.getTask(task.id).title, input.title);
  taskAudit(f, result, intent, grantProof, true);
});

test('a later policy revision fences a registered grant and cannot be rebound by changing context', t => {
  const f = configured(t), task = f.create(), input = { title: 'Fenced delegated edit' };
  const intent = intentForTask(f, EXECUTOR, task, input, { expectedPolicyRevision: f.revision() + 1 });
  const { grantProof } = registerGrant(f, [intent]);
  f.setAuthorize(() => undefined);
  ownerPolicy(f, { upsert: [role('work', { title: 'Updated work policy' })] });
  unchanged(f, intent.requestId, [task], () =>
    f.store.editTask(task.id, input, context(intent, grantProof)), 'ROLE_POLICY_REVISION_CONFLICT');
  unchanged(f, intent.requestId, [task], () => f.store.editTask(task.id, input,
    { ...context(intent, grantProof), expectedPolicyRevision: f.revision() }), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('revocation rejects fresh granted work while the original committed request replays unchanged', t => {
  const f = configured(t), task = f.create();
  const first = intentForTask(f, EXECUTOR, task, { title: 'Committed before revocation' },
    { expectedPolicyRevision: f.revision() + 1 });
  const second = intentForTask(f, EXECUTOR, { ...task, revision: task.revision + 1 },
    { title: 'Must remain unwritten after revocation' }, { expectedPolicyRevision: f.revision() + 2 });
  const { grantProof } = registerGrant(f, [first, second]);
  const result = f.store.editTask(task.id, first.operands.input, context(first, grantProof));
  taskAudit(f, result, first, grantProof, true);
  const originalReceipt = f.store.getRequest(first.requestId);
  ownerPolicy(f, { projectOwner: { action: 'revoke', grantId: grantProof.payload.grantId,
    expectedGrantRevision: 1 } });
  const grant = f.store.getRolePolicy().header.projectOwner.grants[0];
  assert.equal(grant.status, 'revoked');
  assert.equal(grant.revision, 2);
  unchanged(f, second.requestId, [task], () => f.store.editTask(task.id,
    second.operands.input, context(second, grantProof)), 'PROJECT_OWNER_GRANT_INACTIVE');
  const events = f.events(), policy = f.store.getRolePolicy(), current = f.store.getTask(task.id);
  f.setNow(NOW + PROOF_MS + 1);
  f.setAuthorize(() => false);
  const replay = f.store.editTask(task.id, first.operands.input, context(first, grantProof), { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, result);
  assert.deepEqual(f.store.getRequest(first.requestId), originalReceipt);
  assert.deepEqual(f.events(), events);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  assert.deepEqual(f.store.getTask(task.id), current);
});

test('unconfigured setup and invalid signatures leave policy, tasks, events and requests unwritten', t => {
  const f = fixture(t, { trustedBootstrap: false }), task = f.create();
  const requestId = randomUUID(), input = { projectOwner: { action: 'bootstrap' } };
  const bootstrapProof = detached(f, 'bootstrap', { projectId: PROJECT, ownerId: OWNER.sessionUuid,
    registrarActorId: REGISTRAR.sessionUuid, requestId, expectedPolicyRevision: f.revision(), publicKey: f.publicKey });
  unchanged(f, requestId, [task], () => f.store.updateRolePolicy(input, {
    actor: REGISTRAR, requestId, expectedPolicyRevision: f.revision(), ownerProof: bootstrapProof,
  }), 'PROJECT_OWNER_BOOTSTRAP_NOT_CONFIGURED');
  const absent = intentForTask(f, OWNER, task, { title: 'No registered owner' });
  unchanged(f, absent.requestId, [task], () => f.store.editTask(task.id,
    absent.operands.input, context(absent, ownerProof(f, absent))), 'PROJECT_OWNER_NOT_CONFIGURED');
  const g = configured(t), target = g.create();
  const intent = intentForTask(g, OWNER, target, { title: 'Wrong signer' });
  const wrongKey = generateKeyPairSync('ed25519').privateKey;
  const invalid = detached(g, 'intent', { ownerId: OWNER.sessionUuid, ownerBindingRevision: 1, intent },
    g.now() + PROOF_MS, wrongKey);
  unchanged(g, intent.requestId, [target], () => g.store.editTask(target.id,
    intent.operands.input, context(intent, invalid)), 'PROJECT_OWNER_SIGNATURE_INVALID');
});

test('explicit profile false still rejects owner task and policy writes', t => {
  const f = configured(t), task = f.create();
  f.setAuthorize(() => false);
  const taskIntent = intentForTask(f, OWNER, task, { title: 'Profile-denied edit' });
  unchanged(f, taskIntent.requestId, [task], () => f.store.editTask(task.id,
    taskIntent.operands.input, context(taskIntent, ownerProof(f, taskIntent))), 'NOT_AUTHORIZED');
  const input = { upsert: [role('work', { title: 'Profile-denied policy' })] };
  const policyIntent = intentForPolicy(f, input), proof = ownerProof(f, policyIntent);
  unchanged(f, policyIntent.requestId, [task], () =>
    f.store.updateRolePolicy(input, context(policyIntent, proof)), 'NOT_AUTHORIZED');
});

test('owner proofs preserve actual holder, observed assignment generation and lease checks', t => {
  const f = configured(t), otherHeld = f.claim(f.create(), EXECUTOR);
  const otherWait = derivedWaitParts(otherHeld, 'owner-held-check', 'Inspect the existing operation.');
  const input = otherWait.input;
  const notHolder = intentForTask(f, OWNER, otherHeld, otherWait.publicInput, { operation: 'wait' });
  unchanged(f, notHolder.requestId, [otherHeld], () => f.store.waitTask(otherHeld.id,
    input, { ...context(notHolder, ownerProof(f, notHolder)), ownerPublicInput: otherWait.publicInput }), 'STALE_ASSIGNMENT');
  const ownHeld = f.claim(f.create(), OWNER);
  const ownWait = derivedWaitParts(ownHeld, 'owner-own-held-check', 'Inspect the existing operation.');
  const stale = intentForTask(f, OWNER, ownHeld, ownWait.publicInput,
    { operation: 'wait', assignmentGeneration: ownHeld.assignmentGeneration + 1 });
  unchanged(f, stale.requestId, [ownHeld], () => f.store.waitTask(ownHeld.id,
    ownWait.input, { ...context(stale, ownerProof(f, stale)), ownerPublicInput: ownWait.publicInput }), 'STALE_ASSIGNMENT');
  f.setNow(NOW + LEASE);
  const expired = intentForTask(f, OWNER, ownHeld, ownWait.publicInput, { operation: 'wait' });
  unchanged(f, expired.requestId, [ownHeld], () => f.store.waitTask(ownHeld.id,
    ownWait.input, { ...context(expired, ownerProof(f, expired)), ownerPublicInput: ownWait.publicInput }), 'ASSIGNMENT_EXPIRED');
});

test('the real Store commit respects both an earlier proof deadline and an earlier held lease deadline', t => {
  for (const [label, proofDuration, deadline] of [
    ['proof-first', LEASE / 2, NOW + LEASE / 2],
    ['lease-first', LEASE * 2, NOW + LEASE],
  ]) {
    const f = configured(t), control = f.claim(f.create(), OWNER), target = f.claim(f.create(), OWNER);
    const trustedInspections = new Map();
    f.store = f.open({ initialize: false, verifyInspection: ({ inspection }) => {
      const expected = trustedInspections.get(inspection.runId);
      return expected !== undefined && canonical(inspection) === canonical(expected);
    } });
    const controlWait = derivedWaitParts(control, label + '-control', 'Inspect control operation.');
    const controlInput = controlWait.input;
    trustedInspections.set(controlInput.run.runId, structuredClone(controlInput.inspection));
    const controlIntent = intentForTask(f, OWNER, control, controlWait.publicInput, { operation: 'wait' });
    const controlProof = ownerProof(f, controlIntent, NOW + proofDuration);
    const controlResult = f.store.waitTask(control.id, controlInput,
      { ...context(controlIntent, controlProof), ownerPublicInput: controlWait.publicInput });
    assert.equal(f.store.getTask(control.id).state, 'waiting');
    assert.deepEqual(f.store.getTask(control.id).assignment, control.assignment);
    taskAudit(f, controlResult, controlIntent, controlProof);
    const targetWait = derivedWaitParts(target, label + '-target', 'Must not commit at the deadline.');
    const input = targetWait.input;
    trustedInspections.set(input.run.runId, structuredClone(input.inspection));
    const intent = intentForTask(f, OWNER, target, targetWait.publicInput, { operation: 'wait' });
    const proof = ownerProof(f, intent, NOW + proofDuration);
    let observedAuthorization = 0;
    f.setAuthorize(({ action, input: actualInput }) => {
      if (action === 'wait' && actualInput.run.runId === input.run.runId) {
        observedAuthorization++;
        // Public authorize runs after owner proof verification. The captured
        // planning time remains live, but the real writer sees this boundary.
        f.setNow(deadline);
      }
      return true;
    });
    unchanged(f, intent.requestId, [target], () =>
      f.store.waitTask(target.id, input,
        { ...context(intent, proof), ownerPublicInput: targetWait.publicInput }), 'ASSIGNMENT_EXPIRED');
    assert.equal(observedAuthorization, 1, label);
    assert.equal(f.now(), deadline, label);
    // The published native retainLeaseDeadline and transaction-end checks
    // re-read the same injected now callback and reject deadline equality.
    // Require their exact existing refusal, with no receipt or mutation.
  }
});

// Contract1957 additions: native Store workflow cases, authored as source only.
const stableLaunchFields = ['projectId', 'taskId', 'attemptId', 'resourceId', 'taskRevision',
  'assignmentId', 'initiatingSessionId', 'shiftVersion', 'commandRef', 'commandDigest'];

function derivedInspection(task, overrides = {}) {
  const runId = 'derived-' + task.id;
  return {
    schemaVersion: 1, projectId: PROJECT, taskId: task.id, runId,
    attemptId: 'attempt-' + task.id, resourceId: task.resource ?? 'fixture-resource-' + task.id,
    taskRevision: task.revision, assignmentId: task.assignment.id,
    initiatingSessionId: OWNER.sessionUuid, shiftVersion: 'owner-derived-source-fixture',
    commandRef: 'commands/source-fixture.json', commandDigest: 'a'.repeat(64),
    state: 'running', runnerState: 'running',
    createdAt: new Date(NOW).toISOString(), startedAt: new Date(NOW).toISOString(),
    finishedAt: null, observedAt: new Date(NOW).toISOString(),
    receiptRef: '.nomera-shift/operations/' + runId + '/receipt.json',
    logRef: '.nomera-shift/operations/' + runId + '/stdout.log',
    observationRef: 'details:' + randomUUID(),
    instance: { runnerKind: 'source-fixture', runnerId: 'fixture-' + task.id,
      processId: 424242, startFingerprint: 'synthetic-' + task.id },
    outcome: null, blocker: null, ...overrides,
  };
}

function derivedRun(inspection) {
  return Object.fromEntries(['runId', 'attemptId', 'resourceId', 'receiptRef', 'instance', 'shiftVersion']
    .filter(key => Object.hasOwn(inspection, key))
    .map(key => [key, structuredClone(inspection[key])]));
}

function retainedDerivedState(f, task, requestId) {
  return { task: f.store.getTask(task.id), receipt: f.store.getRequest(requestId),
    policy: f.store.getRolePolicy(), events: f.events() };
}

function assertRetainedDerivedState(f, task, requestId, before) {
  assert.deepEqual(retainedDerivedState(f, task, requestId), before);
}

test('delegated owner wait signs original optional operands, verifies full frozen inspection and replays a changed observation once', t => {
  const f = configured(t), task = f.claim(f.create(), EXECUTOR);
  const trusted = derivedInspection(task, { initiatingSessionId: EXECUTOR.sessionUuid }), seen = [];
  const store = f.open({ initialize: false, verifyInspection: ({ actor, inspection }) => {
    seen.push(structuredClone(inspection));
    return actor.sessionUuid === EXECUTOR.sessionUuid && canonical(inspection) === canonical(trusted);
  } });
  const publicInput = { runId: trusted.runId, next: 'Inspect the original operation.' };
  const input = { run: derivedRun(trusted), nextAction: publicInput.next, release: false,
    inspection: structuredClone(trusted) };
  const intent = intentForTask(f, EXECUTOR, task, publicInput,
    { operation: 'wait', expectedPolicyRevision: f.revision() + 1 });
  const { grantProof: proof } = registerGrant(f, [intent]);
  const ctx = { ...context(intent, proof), ownerPublicInput: structuredClone(publicInput) };

  const otherPublic = { ...publicInput, next: 'A different owner request.' };
  unchanged(f, intent.requestId, [task], () => store.waitTask(task.id,
    { ...structuredClone(input), nextAction: otherPublic.next },
    { ...ctx, ownerPublicInput: otherPublic }), 'PROJECT_OWNER_PROOF_MISMATCH');
  assert.equal(seen.length, 0, 'Invalid signed public operands must not reach the trusted inspector.');

  const untrusted = structuredClone(input);
  untrusted.inspection.observationRef = 'details:' + randomUUID();
  unchanged(f, intent.requestId, [task], () => store.waitTask(task.id, untrusted, ctx),
    'INSPECTION_UNVERIFIED');
  assert.equal(seen.length, 1);

  let authorizationCalls = 0;
  f.setAuthorize(({ action }) => {
    if (action === 'wait') {
      authorizationCalls++;
      input.nextAction = 'Caller mutation after capture.';
      input.run.instance.startFingerprint = 'caller-substitution';
      input.inspection.observedAt = new Date(NOW + 1234).toISOString();
    }
    return true;
  });
  const result = store.waitTask(task.id, input, ctx);
  const after = f.store.getTask(task.id);
  assert.equal(authorizationCalls, 1);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen.at(-1), trusted);
  assert.equal(after.state, 'waiting');
  assert.equal(after.nextAction, publicInput.next);
  assert.equal(after.run.instance.startFingerprint, trusted.instance.startFingerprint);
  assert.deepEqual(after.run.inspection, { ...trusted, recordedAt: new Date(NOW).toISOString() });
  assert.deepEqual(after.assignment, task.assignment);
  taskAudit(f, result, intent, proof, true);

  const retained = retainedDerivedState(f, task, intent.requestId);
  const later = { run: derivedRun(trusted), nextAction: publicInput.next, release: false,
    inspection: { ...structuredClone(trusted),
      observedAt: new Date(NOW + PROOF_MS + 1).toISOString(), observationRef: 'details:' + randomUUID() } };
  f.setNow(NOW + PROOF_MS + 1);
  f.setAuthorize(() => { authorizationCalls++; return false; });
  const replay = store.waitTask(task.id, later, ctx, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, result);
  assert.equal(seen.length, 2);
  assert.equal(authorizationCalls, 1);
  assertRetainedDerivedState(f, task, intent.requestId, retained);
  for (const explicit of [
    { ...publicInput, receiptRef: trusted.receiptRef },
    { ...publicInput, release: false },
  ]) {
    assert.throws(() => store.waitTask(task.id, later, { ...ctx, ownerPublicInput: explicit }),
      { code: 'REQUEST_ID_CONFLICT' });
    assertRetainedDerivedState(f, task, intent.requestId, retained);
  }
});

test('owner resume signs an empty operation input but executes only the original trusted inspection', t => {
  const f = configured(t), held = f.claim(f.create(), OWNER), seen = [];
  let trusted = derivedInspection(held);
  const store = f.open({ initialize: false, verifyInspection: ({ actor, inspection }) => {
    seen.push(structuredClone(inspection));
    return actor.sessionUuid === OWNER.sessionUuid && canonical(inspection) === canonical(trusted);
  } });
  // Link one trusted synthetic run through the ordinary no-proof wait path.
  // No lifecycle reservation or command is created or started by this fixture.
  store.waitTask(held.id, { run: derivedRun(trusted), nextAction: 'Inspect the linked fixture.',
    inspection: structuredClone(trusted) }, taskContext(OWNER, held));
  const task = f.store.getTask(held.id);
  f.setNow(NOW + 10);
  trusted = { ...trusted, state: 'completed', runnerState: 'succeeded',
    finishedAt: new Date(NOW + 1).toISOString(), observedAt: new Date(NOW + 10).toISOString(),
    observationRef: 'details:' + randomUUID(), outcome: { exitCode: 0, signal: null } };
  const input = { inspection: structuredClone(trusted) };
  const intent = intentForTask(f, OWNER, task, {}, { operation: 'resume' });
  const proof = ownerProof(f, intent), ctx = context(intent, proof);

  const unrelated = { inspection: { ...structuredClone(trusted), runId: 'another-run' } };
  unchanged(f, intent.requestId, [task], () => store.resumeTask(task.id, unrelated, ctx), 'RUN_MISMATCH');
  assert.equal(seen.length, 1, 'A different linked run must fail before its inspector is consulted.');
  const untrusted = { inspection: { ...structuredClone(trusted), observationRef: 'details:' + randomUUID() } };
  unchanged(f, intent.requestId, [task], () => store.resumeTask(task.id, untrusted, ctx), 'INSPECTION_UNVERIFIED');
  assert.equal(seen.length, 2);

  let authorizationCalls = 0;
  f.setAuthorize(({ action }) => {
    if (action === 'resume') {
      authorizationCalls++;
      input.inspection.state = 'unknown';
      input.inspection.instance.startFingerprint = 'caller-substitution';
    }
    return true;
  });
  const result = store.resumeTask(task.id, input, ctx);
  const after = f.store.getTask(task.id);
  assert.equal(authorizationCalls, 1);
  assert.equal(seen.length, 3);
  assert.deepEqual(seen.at(-1), trusted);
  assert.equal(after.state, 'in_progress');
  assert.equal(after.run.state, 'completed');
  assert.deepEqual(after.run.inspection, { ...trusted, recordedAt: new Date(NOW + 10).toISOString() });
  assert.deepEqual(after.assignment, task.assignment);
  taskAudit(f, result, intent, proof);

  const retained = retainedDerivedState(f, task, intent.requestId);
  const later = { inspection: { ...structuredClone(trusted),
    observedAt: new Date(NOW + PROOF_MS + 11).toISOString(), observationRef: 'details:' + randomUUID() } };
  f.setNow(NOW + PROOF_MS + 11);
  f.setAuthorize(() => { authorizationCalls++; return false; });
  const replay = store.resumeTask(task.id, later, ctx, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, result);
  assert.equal(seen.length, 3);
  assert.equal(authorizationCalls, 1);
  assertRetainedDerivedState(f, task, intent.requestId, retained);
});


function derivedWaitParts(task, runId, next) {
  const inspection = derivedInspection(task, { runId,
    receiptRef: '.nomera-shift/operations/' + runId + '/receipt.json',
    logRef: '.nomera-shift/operations/' + runId + '/stdout.log',
    initiatingSessionId: task.assignment.holder.sessionUuid });
  return { publicInput: { runId, next }, input: { run: derivedRun(inspection),
    nextAction: next, inspection } };
}

function derivedReservation(task) {
  const stable = {
    projectId: PROJECT, taskId: task.id, attemptId: 'attempt-' + task.id,
    resourceId: task.resource, taskRevision: task.revision, assignmentId: task.assignment.id,
    initiatingSessionId: OWNER.sessionUuid, shiftVersion: 'owner-derived-source-fixture',
    commandRef: 'commands/source-fixture.json', commandDigest: 'a'.repeat(64),
  };
  const runId = 'launch-' + task.id, prefix = '.nomera-shift/operations/' + runId;
  return { schemaVersion: 1, ...stable, runId, requestDigest: digest(stable), state: 'reserved',
    createdAt: new Date(NOW).toISOString(), observedAt: new Date(NOW).toISOString(),
    startedAt: null, finishedAt: null, instance: {},
    receiptRef: prefix + '/reservation.json', snapshotRef: prefix + '/receipt.json',
    logRef: prefix + '/stdout.log', stderrRef: prefix + '/stderr.log',
    detailsRef: prefix + '/reservation.json', resultRef: 'source-fixture/result.json',
    expectedArtifacts: [], outcome: null };
}

test('owner launch binds stable command bytes while full trusted reservation survives capture and retained replay', t => {
  const f = configured(t), id = randomUUID(), resource = 'fixture-' + randomUUID();
  f.store.createTask({ id, role: 'work', resource, title: 'Owner launch source fixture',
    acceptance: 'Admit exactly the trusted reservation without spawning a command.' },
  { actor: REGISTRAR, requestId: randomUUID() });
  const task = f.claim(f.store.getTask(id), OWNER);
  assert.equal(task.resource, resource);
  const trusted = derivedReservation(task), seen = [];
  const store = f.open({ initialize: false, verifyLaunch: ({ actor, reservation }) => {
    seen.push(structuredClone(reservation));
    return actor.sessionUuid === OWNER.sessionUuid && canonical(reservation) === canonical(trusted);
  } });
  const input = { reservation: structuredClone(trusted) };
  const semantic = { reservation: Object.fromEntries(stableLaunchFields.map(key => [key, trusted[key]])) };
  const intent = intentForTask(f, OWNER, task, semantic, { operation: 'launch' });
  const proof = ownerProof(f, intent), ctx = context(intent, proof);

  const changedCommand = { reservation: { ...structuredClone(trusted), commandDigest: 'b'.repeat(64) } };
  unchanged(f, intent.requestId, [task], () => store.authorizeLaunchTask(task.id, changedCommand, ctx),
    'PROJECT_OWNER_PROOF_MISMATCH');
  assert.equal(seen.length, 0);
  const untrusted = { reservation: { ...structuredClone(trusted), logRef: 'different-unsigned-log.json' } };
  unchanged(f, intent.requestId, [task], () => store.authorizeLaunchTask(task.id, untrusted, ctx),
    'LAUNCH_UNVERIFIED');
  assert.equal(seen.length, 1);

  let authorizationCalls = 0;
  f.setAuthorize(({ action }) => {
    if (action === 'launch') {
      authorizationCalls++;
      input.reservation.commandDigest = 'c'.repeat(64);
      input.reservation.observedAt = new Date(NOW + 1234).toISOString();
    }
    return true;
  });
  const result = store.authorizeLaunchTask(task.id, input, ctx);
  const after = f.store.getTask(task.id);
  assert.equal(authorizationCalls, 1);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen.at(-1), trusted);
  assert.equal(after.state, 'waiting');
  assert.equal(after.run.runId, trusted.runId);
  assert.equal(after.run.commandDigest, trusted.commandDigest);
  assert.equal(after.run.shiftVersion, trusted.shiftVersion);
  assert.equal(after.run.receiptRef, trusted.receiptRef);
  assert.deepEqual(after.assignment, task.assignment);
  taskAudit(f, result, intent, proof);

  const retained = retainedDerivedState(f, task, intent.requestId);
  const later = { reservation: { ...structuredClone(trusted),
    observedAt: new Date(NOW + PROOF_MS + 1).toISOString() } };
  f.setNow(NOW + PROOF_MS + 1);
  f.setAuthorize(() => { authorizationCalls++; return false; });
  const replay = store.authorizeLaunchTask(task.id, later, ctx, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, result);
  assert.equal(seen.length, 2);
  assert.equal(authorizationCalls, 1);
  assertRetainedDerivedState(f, task, intent.requestId, retained);
  assert.throws(() => store.authorizeLaunchTask(task.id, changedCommand, ctx),
    { code: 'REQUEST_ID_CONFLICT' });
  assertRetainedDerivedState(f, task, intent.requestId, retained);
});

function administrativeGrant(f, operations = ['edit', 'reassign', 'release', 'role_policy_update']) {
  const granteeKeys = generateKeyPairSync('ed25519');
  const granteePublicKey = granteeKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const grantProof = detached(f, 'administrative-grant', {
    projectId: PROJECT, ownerId: OWNER.sessionUuid, ownerBindingRevision: 1,
    grantId: randomUUID(), granteeId: EXECUTOR.sessionUuid, granteePublicKey, operations,
  });
  ownerPolicy(f, { projectOwner: { action: 'grant', grantProof } });
  const proof = (intent, fields = {}, key = granteeKeys.privateKey) => detached(f, 'delegated-intent', {
    ownerId: OWNER.sessionUuid, ownerBindingRevision: 1, grantId: grantProof.payload.grantId,
    grantRevision: 1, intent, ...fields,
  }, undefined, key);
  return { grantProof, granteeKeys, proof };
}

const administrativeProfile = () => ({ projectId: PROJECT,
  policy: { coordinatorSessionUuids: [] }, roles: ROLES, acceptance: {} });

test('administrative signatures authorize future cross-role reassign and foreign release through the standard predicate', t => {
  const f = configured(t), grant = administrativeGrant(f), profile = administrativeProfile();
  let task = f.claim(f.create(OTHER), OTHER);
  f.store.commentTask(task.id, { kind: 'note', text: 'Retained task evidence. '.repeat(3500) }, taskContext(OTHER, task));
  task = f.store.getTask(task.id);
  assert.ok(Buffer.byteLength(JSON.stringify(task), 'utf8') > 65536);
  const observed = [];
  f.setAuthorize(argument => {
    const allowed = authorizeTaskOperation(profile, argument);
    if (argument.action === 'reassign') {
      assert.equal(allowed, true);
      assert.equal(authorizeTaskOperation(profile, structuredClone(argument)), false,
        'A copied request cannot carry internal verification authority.');
      observed.push(argument);
    }
    return allowed;
  });
  const reassignment = { to: REGISTRAR, reason: 'Delegate existing work with its actual fences.' };
  const first = intentForTask(f, EXECUTOR, task, reassignment, { operation: 'reassign' });
  const firstProof = grant.proof(first);
  const result = f.store.reassignTask(task.id, reassignment, context(first, firstProof));
  task = f.store.getTask(task.id);
  assert.equal(task.assignment.holder.sessionUuid, REGISTRAR.sessionUuid);
  assert.equal(task.assignmentGeneration, first.operands.assignmentGeneration + 1);
  assert.deepEqual(profile.policy.coordinatorSessionUuids, []);
  const firstEvent = f.events().find(event => event.details.requestId === first.requestId);
  assert.equal(firstEvent.actor.sessionUuid, EXECUTOR.sessionUuid);
  assert.equal(firstEvent.details.projectOwner.ownerId, OWNER.sessionUuid);
  assert.equal(firstEvent.details.projectOwner.executorId, EXECUTOR.sessionUuid);
  assert.equal(firstEvent.details.projectOwner.grantId, grant.grantProof.payload.grantId);
  assert.equal(firstEvent.details.projectOwner.grantRevision, 1);
  assert.equal(firstEvent.details.projectOwner.proofDigest, digest(firstProof));

  const release = { reason: 'Keep the task and its history.', nextAction: 'Next actual holder continues.' };
  const second = intentForTask(f, EXECUTOR, task, release, { operation: 'release' });
  f.store.releaseTask(task.id, release, context(second, grant.proof(second)));
  const released = f.store.getTask(task.id);
  assert.equal(released.assignment, null);
  assert.equal(released.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(released.nextAction, release.nextAction);
  assert.deepEqual(released.run, task.run);
  assert.equal(observed.length, 2);
  for (const argument of observed) assert.equal(authorizeTaskOperation(profile, argument), false,
    'The internal verification context ends when the hook returns.');
  const fake = { action: 'reassign', actor: EXECUTOR, task, input: reassignment, projectId: PROJECT,
    ownerProof: firstProof, verified: true, ownerAuthorization: { mode: 'administrative' } };
  assert.equal(authorizeTaskOperation(profile, fake), false);

  ownerPolicy(f, { projectOwner: { action: 'revoke', grantId: grant.grantProof.payload.grantId,
    expectedGrantRevision: 1 } });
  const fresh = intentForTask(f, EXECUTOR, released, { nextAction: 'After revocation' });
  unchanged(f, fresh.requestId, [released],
    () => f.store.editTask(released.id, fresh.operands.input, context(fresh, grant.proof(fresh))),
    'PROJECT_OWNER_GRANT_INACTIVE');
  const retained = f.store.getRequest(first.requestId);
  const replay = f.store.reassignTask(task.id, reassignment, context(first, firstProof), { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, result);
  assert.deepEqual(f.store.getRequest(first.requestId), retained);
  assert.equal(f.store.getTask(task.id).assignment, null);
  assert.throws(() => f.store.reassignTask(task.id, { ...reassignment, reason: 'Changed request' },
    context(first, firstProof)), { code: 'REQUEST_ID_CONFLICT' });
});

test('administrative verification rejects another key, same-name UUID, project, grant fence and missing proof before effects', t => {
  const f = configured(t), grant = administrativeGrant(f), task = f.claim(f.create(OTHER), OTHER);
  const profile = administrativeProfile();
  f.setAuthorize(argument => authorizeTaskOperation(profile, argument));
  const input = { to: REGISTRAR, reason: 'Original reassignment.' };
  const first = intentForTask(f, EXECUTOR, task, input, { operation: 'reassign' });
  for (const [intent, proof, code] of [
    [first, grant.proof(first, {}, f.keys.privateKey), 'PROJECT_OWNER_SIGNATURE_INVALID'],
    [first, grant.proof(first, { grantRevision: 2 }), 'PROJECT_OWNER_PROOF_MISMATCH'],
    [first, grant.proof({ ...first, projectId: 'other-project' }), 'PROJECT_OWNER_PROOF_MISMATCH'],
    [{ ...first, actor: { ...EXECUTOR, sessionUuid: OTHER.sessionUuid } },
      grant.proof({ ...first, actor: { ...EXECUTOR, sessionUuid: OTHER.sessionUuid } }), 'PROJECT_OWNER_PROOF_MISMATCH'],
  ]) unchanged(f, intent.requestId, [task],
    () => f.store.reassignTask(task.id, input, context(intent, proof)), code);
  unchanged(f, first.requestId, [task],
    () => f.store.reassignTask(task.id, input, taskContext(EXECUTOR, task, first.requestId)),
    'NOT_AUTHORIZED');
});

test('administrative delegation preserves a custom hard false and exact-intent coordinator semantics', t => {
  const f = configured(t), grant = administrativeGrant(f), task = f.claim(f.create(OTHER), OTHER);
  const input = { to: REGISTRAR, reason: 'A signed request still respects the caller veto.' };
  let intent = intentForTask(f, EXECUTOR, task, input, { operation: 'reassign' });
  f.setAuthorize(argument => argument.action === 'reassign' ? false : true);
  unchanged(f, intent.requestId, [task],
    () => f.store.reassignTask(task.id, input, context(intent, grant.proof(intent))), 'NOT_AUTHORIZED');

  intent = intentForTask(f, EXECUTOR, task, input, {
    operation: 'reassign', expectedPolicyRevision: f.revision() + 1,
  });
  const old = registerGrant(f, [intent]);
  f.setAuthorize(argument => authorizeTaskOperation(administrativeProfile(), argument));
  unchanged(f, intent.requestId, [task],
    () => f.store.reassignTask(task.id, input, context(intent, old.grantProof)), 'NOT_AUTHORIZED');
});

test('administrative role-policy updates use future observed revisions and preserve revocation control', t => {
  const f = configured(t), grant = administrativeGrant(f);
  f.setAuthorize(argument => authorizeTaskOperation(administrativeProfile(), argument));
  const before = f.store.getRolePolicy().header.projectOwner;
  for (const capacity of [2, 3]) {
    const input = { upsert: [role('future-worker', { capacity })], remove: [] };
    const intent = { projectId: PROJECT, actor: EXECUTOR, requestId: randomUUID(),
      operation: 'role_policy_update', expectedPolicyRevision: f.revision(), operands: { input } };
    const proof = grant.proof(intent), result = f.store.updateRolePolicy(input, context(intent, proof));
    policyEvent(f, result, proof, EXECUTOR);
    assert.equal(f.store.getRolePolicy().roles.find(value => value.id === 'future-worker').capacity, capacity);
    assert.deepEqual(f.store.getRolePolicy().header.projectOwner, before);
  }
  for (const input of [
    { projectOwner: { action: 'revoke', grantId: grant.grantProof.payload.grantId, expectedGrantRevision: 1 } },
    { upsert: [], remove: [], coordinatorSessionUuids: [EXECUTOR.sessionUuid] },
  ]) {
    const intent = { projectId: PROJECT, actor: EXECUTOR, requestId: randomUUID(),
      operation: 'role_policy_update', expectedPolicyRevision: f.revision(), operands: { input } };
    unchanged(f, intent.requestId, [],
      () => f.store.updateRolePolicy(input, context(intent, grant.proof(intent))), 'PROJECT_OWNER_PROOF_MISMATCH');
  }
  const reopened = f.open({ initialize: false, projectOwnerBootstrap: undefined });
  assert.deepEqual(reopened.getRolePolicy().header.projectOwner, before);
});

test('administrative assignment changes keep task, assignment, policy and role-capacity fences', t => {
  const f = configured(t), grant = administrativeGrant(f);
  const task = f.claim(f.create(OTHER), OTHER);
  const secondTask = f.claim(f.create(REGISTRAR), REGISTRAR);
  ownerPolicy(f, { upsert: [role('work', { capacity: 1 })], remove: [] });
  f.setAuthorize(argument => authorizeTaskOperation(administrativeProfile(), argument));
  const input = { to: EXECUTOR, reason: 'Capacity remains enforced.' };
  for (const [overrides, code] of [
    [{ expectedPolicyRevision: f.revision() - 1 }, 'ROLE_POLICY_REVISION_CONFLICT'],
    [{ assignmentGeneration: task.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT'],
    [{}, 'ROLE_BUSY'],
  ]) {
    const intent = intentForTask(f, EXECUTOR, task, input, { operation: 'reassign', ...overrides });
    unchanged(f, intent.requestId, [task, secondTask],
      () => f.store.reassignTask(task.id, input, context(intent, grant.proof(intent))), code);
  }
  const intent = intentForTask(f, EXECUTOR, task, input, { operation: 'reassign' });
  intent.operands.expectedRevision++;
  unchanged(f, intent.requestId, [task],
    () => f.store.reassignTask(task.id, input, context(intent, grant.proof(intent))), 'REVISION_CONFLICT');
});


for (const channel of ['CLI', 'MCP']) {
  test(channel + ' executes administrative reassign and foreign release without ordinary coordinator membership', async t => {
    const f = configured(t), grant = administrativeGrant(f, ['reassign', 'release', 'role_policy_update']);
    let task = f.claim(f.create(OTHER), OTHER);
    const configuration = JSON.parse(fs.readFileSync(path.join(f.root, '.nomera-shift', 'profile.json'), 'utf8'));
    assert.deepEqual(configuration.policy?.coordinatorSessionUuids ?? [], []);
    const open = options => f.open({ ...options, now: f.now });
    let client, serving, wire, serverWire;
    try {
      if (channel === 'MCP') {
        const server = createCallerBoundServer({ projectPath: f.root,
          actor: { sessionUuid: EXECUTOR.sessionUuid, name: EXECUTOR.name }, env: {}, taskStore: open });
        [wire, serverWire] = InMemoryTransport.createLinkedPair();
        client = new Client({ name: 'administrative-grant-native-test', version: '1' }, { capabilities: {} });
        serving = await serveStdio(() => server, { transport: serverWire });
        await client.connect(wire);
      }
      const invoke = async (operation, input, proof) => {
        const args = { taskId: task.id, requestId: proof.payload.intent.requestId,
          expectedRevision: task.revision, assignmentId: task.assignment.id,
          assignmentGeneration: task.assignmentGeneration,
          expectedPolicyRevision: f.revision(), ownerProof: proof, ...input };
        if (channel === 'MCP') {
          const reply = await client.callTool({ name: 'shift_tasks_' + operation, arguments: args });
          return JSON.parse(reply.content[0].text);
        }
        const argv = ['task', operation, task.id, '--project', f.root,
          '--agent-id', EXECUTOR.sessionUuid, '--agent', EXECUTOR.name,
          '--request-id', args.requestId, '--revision', String(args.expectedRevision),
          '--assignment', args.assignmentId, '--generation', String(args.assignmentGeneration),
          '--policy-revision', String(args.expectedPolicyRevision), '--owner-proof', JSON.stringify(proof),
          '--reason', input.reason];
        if (operation === 'reassign') argv.push('--to-agent-id', input.to.sessionUuid, '--to-agent', input.to.name);
        else argv.push('--next', input.next);
        const result = await runCLI(argv, { cwd: f.root, env: {}, openStore: open });
        const value = JSON.parse(result.output);
        assert.equal(result.exitCode, value.ok ? 0 : 1, result.output);
        return value;
      };
      const to = { sessionUuid: REGISTRAR.sessionUuid, name: REGISTRAR.name };
      const input = { to, reason: 'Use the existing public assignment operation.' };
      const first = intentForTask(f, EXECUTOR, task, input, { operation: 'reassign' });
      const reassigned = await invoke('reassign', input, grant.proof(first));
      assert.equal(reassigned.ok, true, JSON.stringify(reassigned));
      task = f.store.getTask(task.id);
      assert.equal(task.assignment.holder.sessionUuid, REGISTRAR.sessionUuid);

      const release = { reason: 'Keep the existing history.', next: 'A future holder continues.' };
      const second = intentForTask(f, EXECUTOR, task,
        { reason: release.reason, nextAction: release.next }, { operation: 'release' });
      const released = await invoke('release', release, grant.proof(second));
      assert.equal(released.ok, true, JSON.stringify(released));
      const current = f.store.getTask(task.id);
      assert.equal(current.assignment, null);
      assert.equal(current.nextAction, release.next);
      const delta = { upsert: [role('future-public-worker', { capacity: 2 })], remove: [] };
      const policyIntent = { projectId: PROJECT, actor: EXECUTOR, requestId: randomUUID(),
        operation: 'role_policy_update', expectedPolicyRevision: f.revision(), operands: { input: delta } };
      const policyProof = grant.proof(policyIntent);
      let updated;
      if (channel === 'MCP') {
        const reply = await client.callTool({ name: 'shift_roles_policy_update', arguments: {
          requestId: policyIntent.requestId, expectedPolicyRevision: policyIntent.expectedPolicyRevision,
          delta, ownerProof: policyProof,
        } });
        updated = JSON.parse(reply.content[0].text);
      } else {
        const result = await runCLI(['role', 'policy-update', '--project', f.root,
          '--agent-id', EXECUTOR.sessionUuid, '--agent', EXECUTOR.name,
          '--request-id', policyIntent.requestId, '--policy-revision', String(policyIntent.expectedPolicyRevision),
          '--delta', JSON.stringify(delta), '--owner-proof', JSON.stringify(policyProof)],
        { cwd: f.root, env: {}, openStore: open });
        assert.equal(result.exitCode, 0, result.output);
        updated = JSON.parse(result.output);
      }
      assert.equal(updated.ok, true, JSON.stringify(updated));
      assert.equal(f.store.getRolePolicy().roles.find(value => value.id === 'future-public-worker').capacity, 2);
      const events = f.events().filter(event =>
        [first.requestId, second.requestId, policyIntent.requestId].includes(event.details.requestId));
      assert.equal(events.length, 3);
      for (const event of events) {
        assert.equal(event.actor.sessionUuid, EXECUTOR.sessionUuid);
        assert.equal(event.details.projectOwner.ownerId, OWNER.sessionUuid);
        assert.equal(event.details.projectOwner.executorId, EXECUTOR.sessionUuid);
        assert.equal(event.details.projectOwner.grantId, grant.grantProof.payload.grantId);
      }
    } finally {
      try { await client?.close(); }
      finally { try { await serving?.close(); } finally { await wire?.close(); await serverWire?.close(); } }
    }
  });
}
