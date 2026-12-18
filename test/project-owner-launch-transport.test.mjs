import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildLaunchOwnerIntent, launchTask } from '../src/launch.mjs';
import { VERSION } from '../src/version.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';

// These tests exercise the public launch path only as far as a deliberate
// Store refusal. They never return a grant or claim Store signature acceptance.
const ACTOR = Object.freeze({
  sessionUuid: '1e4f0322-af25-45ea-8010-b1ee532727c4', name: 'OwnerLaunchTransportTest', role: null,
});

function signedData() {
  return { payload: { kind: 'grant', ownerId: 'test-owner', ownerBindingRevision: 3,
    grantId: 'test-grant', scope: { operations: ['launch'] } }, signature: 'unverified-test-data' };
}

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_OWNER_LAUNCH_TEST_ROOT ?? os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'shift-owner-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'out'));
  const commandRef = 'approved-command.json';
  const bytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, executable: process.execPath,
    args: ['-e', 'throw new Error("Transport tests must never start this payload")'],
    cwd: '.', artifacts: ['out/result.json'], resultRef: 'out/result.json',
    resourceId: 'owner-launch-test',
  }) + '\n');
  fs.writeFileSync(path.join(root, commandRef), bytes, { flag: 'wx' });
  const commandDigest = createHash('sha256').update(bytes).digest('hex');
  const profile = { projectId: 'owner-launch-transport', root,
    runner: { adapter: 'local', commands: { [commandRef]: commandDigest } } };
  const task = { id: 'owner-launch-task', state: 'in_progress', revision: 7,
    resource: 'owner-launch-test', assignmentGeneration: 2,
    assignment: { id: 'owner-launch-assignment', generation: 2, holder: { ...ACTOR },
      expiresAt: new Date(Date.now() + 600000).toISOString() }, run: null };
  const calls = { reads: 0, admissions: [], reservations: [], observations: [], commits: [] };
  const refusal = Object.assign(new Error('Intentional Store refusal before any launch grant'),
    { code: 'OWNER_TRANSPORT_TEST_REFUSAL' });
  let beforeRead = () => {};
  let beforeAdmission = () => {};
  const store = {
    getRequest(id) { calls.reads += 1; beforeRead(id); return null; },
    authorizeLaunchTask(id, input, context, options) {
      calls.admissions.push({ id, input, context, options });
      beforeAdmission();
      throw refusal;
    },
    getTask() { throw new Error('A refused admission must not read a committed task'); },
  };
  const options = { profile, store, task, actor: { ...ACTOR },
    requestId: 'owner-launch-request', attemptId: 'owner-launch-attempt', commandRef,
    expectedRevision: 7, assignmentId: 'owner-launch-assignment', assignmentGeneration: 2,
    onReservation: value => calls.reservations.push(value),
    onCommitted: value => calls.commits.push(value),
    onObserved: value => calls.observations.push(value) };
  return { root, task, options, calls, refusal,
    beforeRead: callback => { beforeRead = callback; },
    beforeAdmission: callback => { beforeAdmission = callback; } };
}

function assertNoLaunch(f, reserved) {
  assert.deepEqual(f.calls.commits, []);
  assert.deepEqual(f.calls.observations, []);
  const operations = path.join(f.root, '.nomera-shift', 'operations');
  if (!reserved) {
    assert.equal(fs.existsSync(operations), false);
    return;
  }
  const dirs = fs.readdirSync(operations);
  assert.equal(dirs.length, 1);
  const directory = path.join(operations, dirs[0]);
  const reservation = JSON.parse(fs.readFileSync(path.join(directory, 'reservation.json'), 'utf8'));
  assert.equal(reservation.state, 'reserved');
  assert.equal(reservation.taskId, f.task.id);
  assert.equal(reservation.initiatingSessionId, ACTOR.sessionUuid);
  assert.equal(fs.existsSync(path.join(directory, 'receipt.json')), true);
  for (const name of ['launch-claim.json', 'supervisor.log', 'runner-entry.json', 'running.json', 'terminal.json']) {
    assert.equal(fs.existsSync(path.join(directory, name)), false, name + ' must not exist');
  }
  assert.equal(fs.existsSync(path.join(f.root, 'out', 'result.json')), false);
}

function assertOriginalFences(f) {
  assert.equal(f.calls.admissions.length, 1);
  const call = f.calls.admissions[0];
  assert.equal(call.id, f.task.id);
  assert.equal(call.context.requestId, 'owner-launch-request');
  assert.deepEqual(call.context.actor, ACTOR);
  assert.equal(call.context.expectedRevision, 7);
  assert.equal(call.context.assignmentId, 'owner-launch-assignment');
  assert.equal(call.context.assignmentGeneration, 2);
  assert.deepEqual(call.options, { includeOutcome: true });
  assert.equal(call.input.reservation.attemptId, 'owner-launch-attempt');
  assert.equal(call.input.reservation.commandRef, 'approved-command.json');
  assert.equal(call.input.reservation.taskRevision, 7);
  assert.equal(call.input.reservation.assignmentId, 'owner-launch-assignment');
  assert.equal(call.input.reservation.initiatingSessionId, ACTOR.sessionUuid);
  assertNoLaunch(f, true);
  return call.context;
}

test('owner proof is detached before a receipt lookup and a reservation callback', async t => {
  const f = fixture(t), proof = signedData(), original = structuredClone(proof);
  f.options.ownerProof = proof;
  f.options.expectedPolicyRevision = 19;
  f.beforeRead(() => { proof.payload.ownerId = 'changed-during-read'; });
  const originalReservationCallback = f.options.onReservation;
  f.options.onReservation = reservation => {
    originalReservationCallback(reservation);
    proof.payload.scope.operations.push('cancel');
    proof.signature = 'changed-during-callback';
    f.options.expectedPolicyRevision = 999;
  };
  await assert.rejects(launchTask(f.options), error => error === f.refusal);
  const context = assertOriginalFences(f);
  assert.deepEqual(context.ownerProof, original);
  assert.notEqual(context.ownerProof, proof);
  assert.equal(context.expectedPolicyRevision, 19);
  assert.equal(Object.isFrozen(context.ownerProof), true);
  assert.equal(Object.isFrozen(context.ownerProof.payload.scope.operations), true);
  assert.equal(proof.payload.ownerId, 'changed-during-read');
  assert.equal(proof.signature, 'changed-during-callback');
  assert.equal(Object.hasOwn(context, 'verified'), false);
  assert.equal(Object.hasOwn(context, 'projectOwnerBootstrap'), false);
});

test('an explicitly observed null policy revision reaches Store unchanged', async t => {
  const f = fixture(t);
  f.options.ownerProof = signedData();
  f.options.expectedPolicyRevision = null;
  await assert.rejects(launchTask(f.options), error => error === f.refusal);
  const context = assertOriginalFences(f);
  assert.equal(context.expectedPolicyRevision, null);
  assert.deepEqual(context.ownerProof, f.options.ownerProof);
});

test('legacy launch leaves absent owner operands absent', async t => {
  const f = fixture(t);
  await assert.rejects(launchTask(f.options), error => error === f.refusal);
  const context = assertOriginalFences(f);
  assert.equal(Object.hasOwn(context, 'ownerProof'), false);
  assert.equal(Object.hasOwn(context, 'expectedPolicyRevision'), false);
});

test('legacy launch preserves a separately supplied policy fence without inventing proof', async t => {
  const f = fixture(t);
  f.options.expectedPolicyRevision = 23;
  await assert.rejects(launchTask(f.options), error => error === f.refusal);
  const context = assertOriginalFences(f);
  assert.equal(context.expectedPolicyRevision, 23);
  assert.equal(Object.hasOwn(context, 'ownerProof'), false);
});

test('cyclic owner proof is refused before receipt lookup or reservation', async t => {
  const f = fixture(t), proof = signedData();
  proof.payload.cycle = proof;
  f.options.ownerProof = proof;
  f.options.expectedPolicyRevision = 1;
  await assert.rejects(launchTask(f.options), { code: 'CANONICAL_JSON_INVALID' });
  assert.equal(f.calls.reads, 0);
  assert.deepEqual(f.calls.admissions, []);
  assertNoLaunch(f, false);
});

test('oversized owner proof is refused before receipt lookup or reservation', async t => {
  const f = fixture(t), proof = signedData();
  proof.signature = 'x'.repeat(65536);
  f.options.ownerProof = proof;
  f.options.expectedPolicyRevision = 1;
  await assert.rejects(launchTask(f.options), { code: 'CANONICAL_JSON_INVALID' });
  assert.equal(f.calls.reads, 0);
  assert.deepEqual(f.calls.admissions, []);
  assertNoLaunch(f, false);
});

for (const [label, value] of [['absent', undefined], ['zero', 0], ['negative', -1],
  ['fraction', 1.5], ['unsafe', Number.MAX_SAFE_INTEGER + 1], ['NaN', NaN],
  ['string', '1'], ['object', {}]]) {
  test('owner proof requires the original observed policy revision: ' + label, async t => {
    const f = fixture(t);
    f.options.ownerProof = signedData();
    f.options.expectedPolicyRevision = value;
    await assert.rejects(launchTask(f.options), { code: 'ROLE_POLICY_REVISION_REQUIRED' });
    assert.equal(f.calls.reads, 0);
    assert.deepEqual(f.calls.admissions, []);
    assertNoLaunch(f, false);
  });
}

test('expired committed receipt preserves the original error and never retries admission', async t => {
  const f = fixture(t);
  f.options.ownerProof = signedData();
  f.options.expectedPolicyRevision = 5;
  const committed = { requestId: f.options.requestId, operation: 'launch' };
  const expired = Object.assign(new Error('Historical receipt expired'), {
    code: 'ALREADY_COMMITTED', details: { requestId: f.options.requestId, committed,
      replayed: false, effect: 'committed', retryable: false },
  });
  f.options.store.getRequest = () => { f.calls.reads += 1; throw expired; };
  await assert.rejects(launchTask(f.options), error => error === expired &&
    error.details.committed === committed && error.details.effect === 'committed' &&
    error.details.retryable === false);
  assert.equal(f.calls.reads, 1);
  assert.deepEqual(f.calls.admissions, []);
  assert.deepEqual(f.calls.reservations, []);
  assertNoLaunch(f, false);
});


// The signing view reads the approved command but creates no operation or
// authority. These cases do not invoke Store or a launch-capable callback.
function builderOptions(f, overrides = {}) {
  return { ...f.options, expectedPolicyRevision: 19, ...overrides };
}

function builderFiles(f) {
  return {
    rootEntries: fs.readdirSync(f.root).sort(),
    outputEntries: fs.readdirSync(path.join(f.root, 'out')).sort(),
    commandBytes: fs.readFileSync(path.join(f.root, f.options.commandRef)),
  };
}

function assertBuilderReadOnly(f, before) {
  assert.equal(f.calls.reads, 0);
  assert.deepEqual(f.calls.admissions, []);
  assert.deepEqual(f.calls.reservations, []);
  assertNoLaunch(f, false);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
  assert.deepEqual(builderFiles(f), before);
}

test('launch intent has the exact signing shape without Store, callbacks or lifecycle writes', t => {
  const f = fixture(t), before = builderFiles(f);
  const commandDigest = createHash('sha256').update(before.commandBytes).digest('hex');
  const intent = buildLaunchOwnerIntent(builderOptions(f));
  assert.deepEqual(intent, {
    projectId: 'owner-launch-transport',
    actor: { ...ACTOR },
    requestId: 'owner-launch-request',
    operation: 'launch',
    expectedPolicyRevision: 19,
    operands: {
      targetId: 'owner-launch-task',
      expectedRevision: 7,
      assignmentId: 'owner-launch-assignment',
      assignmentGeneration: 2,
      input: { reservation: {
        projectId: 'owner-launch-transport',
        taskId: 'owner-launch-task',
        attemptId: 'owner-launch-attempt',
        resourceId: 'owner-launch-test',
        taskRevision: 7,
        assignmentId: 'owner-launch-assignment',
        initiatingSessionId: ACTOR.sessionUuid,
        shiftVersion: VERSION,
        commandRef: 'approved-command.json',
        commandDigest,
      } },
    },
  });
  for (const value of [intent, intent.actor, intent.operands,
    intent.operands.input, intent.operands.input.reservation]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() => { intent.operands.input.reservation.commandRef = 'replacement.json'; }, TypeError);
  assert.throws(() => { intent.actor.sessionUuid = 'replacement-actor'; }, TypeError);
  assertBuilderReadOnly(f, before);
});

test('launch intent remains detached when caller task, profile and actor objects change', t => {
  const f = fixture(t), before = builderFiles(f);
  const intent = buildLaunchOwnerIntent(builderOptions(f));
  const original = structuredClone(intent);
  assert.notEqual(intent.actor, f.options.actor);
  f.options.actor.sessionUuid = 'd464ca66-33fb-47aa-b830-0b84faef5109';
  f.options.actor.name = 'ChangedAfterIntent';
  f.task.id = 'changed-task';
  f.task.resource = 'changed-resource';
  f.task.revision = 99;
  f.task.assignment.generation = 99;
  f.options.profile.projectId = 'changed-project';
  f.options.profile.runner.commands[f.options.commandRef] = '0'.repeat(64);
  assert.deepEqual(intent, original);
  assertBuilderReadOnly(f, before);
});

test('launch intent refuses a stale task revision instead of replacing the observed fence', t => {
  const f = fixture(t), before = builderFiles(f);
  f.task.revision = 8;
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f)), { code: 'REVISION_CONFLICT' });
  assert.equal(f.options.expectedRevision, 7);
  assertBuilderReadOnly(f, before);
});

test('launch intent requires the original matching assignment generation', t => {
  const f = fixture(t), before = builderFiles(f);
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f, { assignmentGeneration: undefined })),
    { code: 'INVALID_INPUT' });
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f, { assignmentGeneration: 3 })),
    { code: 'STALE_ASSIGNMENT' });
  f.task.assignment.generation = 3;
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f)), { code: 'STALE_ASSIGNMENT' });
  assertBuilderReadOnly(f, before);
});

test('launch intent refuses a different holder or assignment ID', t => {
  const f = fixture(t), before = builderFiles(f);
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f, {
    actor: { ...ACTOR, sessionUuid: 'd464ca66-33fb-47aa-b830-0b84faef5109' },
  })), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f, {
    assignmentId: 'different-assignment',
  })), { code: 'STALE_ASSIGNMENT' });
  assertBuilderReadOnly(f, before);
});

test('launch intent preserves an explicit null policy revision and rejects an omitted one', t => {
  const f = fixture(t), before = builderFiles(f);
  const intent = buildLaunchOwnerIntent(builderOptions(f, { expectedPolicyRevision: null }));
  assert.equal(Object.hasOwn(intent, 'expectedPolicyRevision'), true);
  assert.equal(intent.expectedPolicyRevision, null);
  assert.throws(() => buildLaunchOwnerIntent(f.options), { code: 'ROLE_POLICY_REVISION_REQUIRED' });
  assertBuilderReadOnly(f, before);
});

test('changed command bytes require reapproval and then produce a different signing digest', t => {
  const f = fixture(t);
  const original = buildLaunchOwnerIntent(builderOptions(f));
  const commandFile = path.join(f.root, f.options.commandRef);
  const changedBytes = Buffer.concat([fs.readFileSync(commandFile), Buffer.from(' ')]);
  fs.writeFileSync(commandFile, changedBytes);
  const before = builderFiles(f);
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f)), { code: 'COMMAND_CHANGED' });
  assertBuilderReadOnly(f, before);
  const changedDigest = createHash('sha256').update(changedBytes).digest('hex');
  f.options.profile.runner.commands[f.options.commandRef] = changedDigest;
  const revised = buildLaunchOwnerIntent(builderOptions(f));
  const expected = structuredClone(original);
  expected.operands.input.reservation.commandDigest = changedDigest;
  assert.notEqual(changedDigest, original.operands.input.reservation.commandDigest);
  assert.deepEqual(revised, expected);
  assertBuilderReadOnly(f, before);
});

test('launch intent refuses an approved command bound to a different task resource', t => {
  const f = fixture(t), before = builderFiles(f);
  f.task.resource = 'different-existing-resource';
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f)), { code: 'COMMAND_RESOURCE_MISMATCH' });
  assertBuilderReadOnly(f, before);
});

test('launch intent refuses an exhausted public operation budget without effects', t => {
  const f = fixture(t), before = builderFiles(f);
  const operationContext = Object.freeze({ remainingMs: () => 0 });
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f, { operationContext })),
    { code: 'RUN_DEADLINE_EXCEEDED' });
  assertBuilderReadOnly(f, before);
});

test('launch intent cannot be combined with an owner proof, including explicit null', t => {
  const f = fixture(t), before = builderFiles(f);
  for (const ownerProof of [signedData(), null]) {
    assert.throws(() => buildLaunchOwnerIntent(builderOptions(f, { ownerProof })),
      { code: 'INVALID_INPUT' });
  }
  assertBuilderReadOnly(f, before);
});

test('launch intent requires a known live selected lease', t => {
  const f = fixture(t), before = builderFiles(f);
  f.task.assignment.expiresAt = '2000-01-01T00:00:00.000Z';
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f)), { code: 'ASSIGNMENT_EXPIRED' });
  f.task.assignment.expiresAt = 'not-a-valid-expiry';
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f)), { code: 'ASSIGNMENT_EXPIRY_UNKNOWN' });
  assertBuilderReadOnly(f, before);
});

test('launch intent refuses a task with an existing operation without inspecting or replacing it', t => {
  const f = fixture(t), before = builderFiles(f);
  f.task.run = { runId: 'already-selected-run', attemptId: 'already-selected-attempt' };
  assert.throws(() => buildLaunchOwnerIntent(builderOptions(f)), { code: 'RUN_CONFLICT' });
  assertBuilderReadOnly(f, before);
});


test('owner launch keeps the original frozen actor across receipt and reservation callbacks', async t => {
  const f = fixture(t), originalActor = f.options.actor;
  f.options.ownerProof = signedData();
  f.options.expectedPolicyRevision = 19;
  f.beforeRead(() => {
    originalActor.sessionUuid = 'd464ca66-33fb-47aa-b830-0b84faef5109';
    originalActor.name = 'ChangedDuringReceiptRead';
  });
  const originalReservationCallback = f.options.onReservation;
  f.options.onReservation = reservation => {
    originalReservationCallback(reservation);
    originalActor.role = 'changed-during-reservation';
  };
  await assert.rejects(launchTask(f.options), error => error === f.refusal);
  const context = assertOriginalFences(f);
  assert.deepEqual(context.actor, ACTOR);
  assert.notEqual(context.actor, originalActor);
  assert.equal(Object.isFrozen(context.actor), true);
  assert.throws(() => { context.actor.sessionUuid = 'replacement-actor'; }, TypeError);
  assert.equal(originalActor.sessionUuid, 'd464ca66-33fb-47aa-b830-0b84faef5109');
  assert.equal(originalActor.name, 'ChangedDuringReceiptRead');
  assert.equal(originalActor.role, 'changed-during-reservation');
});


test('launch intent captures original actor and selected fields before the first budget callback', t => {
  const f = fixture(t), before = builderFiles(f);
  let budgetCalls = 0;
  const operationContext = {
    remainingMs() {
      if (budgetCalls++ === 0) {
        f.options.actor.name = 'ChangedDuringInitialBudget';
        f.task.id = 'changed-during-budget-task';
        f.task.resource = 'changed-during-budget-resource';
        f.options.profile.projectId = 'changed-during-budget-project';
      }
      return 60000;
    },
  };
  const intent = buildLaunchOwnerIntent(builderOptions(f, { operationContext }));
  assert.deepEqual(intent, {
    projectId: 'owner-launch-transport',
    actor: { ...ACTOR },
    requestId: 'owner-launch-request',
    operation: 'launch',
    expectedPolicyRevision: 19,
    operands: {
      targetId: 'owner-launch-task',
      expectedRevision: 7,
      assignmentId: 'owner-launch-assignment',
      assignmentGeneration: 2,
      input: { reservation: {
        projectId: 'owner-launch-transport',
        taskId: 'owner-launch-task',
        attemptId: 'owner-launch-attempt',
        resourceId: 'owner-launch-test',
        taskRevision: 7,
        assignmentId: 'owner-launch-assignment',
        initiatingSessionId: ACTOR.sessionUuid,
        shiftVersion: VERSION,
        commandRef: 'approved-command.json',
        commandDigest: createHash('sha256').update(before.commandBytes).digest('hex'),
      } },
    },
  });
  assert.equal(budgetCalls > 0, true);
  assert.equal(f.options.actor.name, 'ChangedDuringInitialBudget');
  assert.equal(f.task.id, 'changed-during-budget-task');
  assert.equal(f.task.resource, 'changed-during-budget-resource');
  assert.equal(f.options.profile.projectId, 'changed-during-budget-project');
  assertBuilderReadOnly(f, before);
});

test('owner launch captures original actor and proof before the first budget callback', async t => {
  const f = fixture(t), proof = signedData(), originalProof = structuredClone(proof);
  f.options.ownerProof = proof;
  f.options.expectedPolicyRevision = 19;
  let budgetCalls = 0;
  f.options.operationContext = {
    remainingMs() {
      if (budgetCalls++ === 0) {
        f.options.actor.name = 'ChangedDuringInitialBudget';
        proof.signature = 'changed-during-initial-budget';
      }
      return 60000;
    },
  };
  await assert.rejects(launchTask(f.options), error => error === f.refusal);
  const context = assertOriginalFences(f);
  assert.deepEqual(context.actor, ACTOR);
  assert.deepEqual(context.ownerProof, originalProof);
  assert.notEqual(context.actor, f.options.actor);
  assert.notEqual(context.ownerProof, proof);
  assert.equal(context.expectedPolicyRevision, 19);
  assert.equal(Object.isFrozen(context.actor), true);
  assert.equal(Object.isFrozen(context.ownerProof), true);
  assert.equal(budgetCalls > 0, true);
  assert.equal(f.options.actor.name, 'ChangedDuringInitialBudget');
  assert.equal(proof.signature, 'changed-during-initial-budget');
});


// Historical receipt/event values below are accepted-history contract doubles,
// not cryptographic acceptance or a real Store commit. Only the reservation is
// produced by public launchTask, whose initial Store admission always refuses.
function historyDigest(value) {
  return createHash('sha256').update(canonicalJson(value, { maxBytes: 64 * 1024 })).digest('hex');
}

async function historicalLaunchFixture(t, { delegated = false } = {}) {
  const f = fixture(t);
  const originalTask = structuredClone(f.task);
  await assert.rejects(launchTask(f.options), error => error === f.refusal);
  assertOriginalFences(f);
  const operations = path.join(f.root, '.nomera-shift', 'operations');
  const names = fs.readdirSync(operations);
  assert.equal(names.length, 1);
  const directory = path.join(operations, names[0]);
  const reservationFile = path.join(directory, 'reservation.json');
  const reservationBytes = fs.readFileSync(reservationFile);
  const { recordDigest: ignoredRecordDigest, ...reservation } = JSON.parse(reservationBytes.toString('utf8'));
  const commandDigest = createHash('sha256')
    .update(fs.readFileSync(path.join(f.root, 'approved-command.json'))).digest('hex');
  const expectedIntent = {
    projectId: 'owner-launch-transport',
    actor: { ...ACTOR },
    requestId: 'owner-launch-request',
    operation: 'launch',
    expectedPolicyRevision: 19,
    operands: {
      targetId: 'owner-launch-task',
      expectedRevision: 7,
      assignmentId: 'owner-launch-assignment',
      assignmentGeneration: 2,
      input: { reservation: {
        projectId: 'owner-launch-transport',
        taskId: 'owner-launch-task',
        attemptId: 'owner-launch-attempt',
        resourceId: 'owner-launch-test',
        taskRevision: 7,
        assignmentId: 'owner-launch-assignment',
        initiatingSessionId: ACTOR.sessionUuid,
        shiftVersion: VERSION,
        commandRef: 'approved-command.json',
        commandDigest,
      } },
    },
  };
  const ownerId = delegated ? '69fb99c3-4465-4456-8b76-e72835853666' : ACTOR.sessionUuid;
  const proof = {
    payload: delegated
      ? { kind: 'grant', ownerId, ownerBindingRevision: 3, granteeId: ACTOR.sessionUuid,
        grantId: 'owner-delegation-history', operations: [expectedIntent], expiresAtMs: 1 }
      : { kind: 'intent', ownerId, ownerBindingRevision: 3, intent: expectedIntent, expiresAtMs: 1 },
    signature: 'test-only-historical-proof',
  };
  const receipt = {
    requestId: 'owner-launch-request', operation: 'launch', projectId: 'owner-launch-transport',
    actorId: ACTOR.sessionUuid, target: { kind: 'task', id: 'owner-launch-task' },
    result: { runId: reservation.runId, attemptId: 'owner-launch-attempt',
      commandDigest, grantId: 'grant-history' },
  };
  const event = {
    seq: 17, id: '38496891-434a-44b2-970c-b7b2bfa0de66',
    projectId: 'owner-launch-transport', taskId: 'owner-launch-task', action: 'launch',
    at: '2026-01-01T00:00:00.000Z', actor: { ...ACTOR }, beforeRevision: 7, afterRevision: 8,
    details: {
      runId: reservation.runId, grantId: 'grant-history', commandDigest,
      requestId: 'owner-launch-request', stateBefore: 'in_progress', stateAfter: 'waiting',
      assignmentBefore: 'owner-launch-assignment', assignmentAfter: 'owner-launch-assignment',
      projectOwner: {
        authorityKind: delegated ? 'project_owner_delegation' : 'project_owner',
        ownerId, ownerBindingRevision: 3, executorId: ACTOR.sessionUuid, policyRevision: 19,
        proofDigest: historyDigest(proof), intentDigest: historyDigest(expectedIntent),
        ...(delegated ? { grantId: 'owner-delegation-history', grantRevision: 2 } : {}),
      },
    },
  };
  const h = { ...f, originalTask, reservation, reservationFile, reservationBytes, directory,
    expectedIntent, proof, receipt, event, previous: { result: receipt }, eventQueries: [] };
  f.calls.reads = 0;
  for (const key of ['admissions', 'reservations', 'observations', 'commits']) f.calls[key].length = 0;
  f.options.ownerProof = proof;
  f.options.expectedPolicyRevision = 19;
  f.task.run = { ...reservation, grantId: 'grant-history' };
  f.options.store.getRequest = id => {
    f.calls.reads += 1;
    assert.equal(id, 'owner-launch-request');
    return h.previous;
  };
  h.pageFor = () => ({ items: [h.event], nextSeq: 17, hasMore: false });
  f.options.store.events = query => {
    h.eventQueries.push(structuredClone(query));
    return h.pageFor(query);
  };
  return h;
}

function assertHistoryDidNotLaunch(h) {
  assert.deepEqual(h.calls.admissions, []);
  assert.deepEqual(h.calls.reservations, []);
  assert.deepEqual(fs.readFileSync(h.reservationFile), h.reservationBytes);
  assert.equal(fs.readdirSync(path.dirname(h.directory)).length, 1);
  for (const name of ['launch-claim.json', 'supervisor.log', 'runner-entry.json', 'running.json', 'terminal.json']) {
    assert.equal(fs.existsSync(path.join(h.directory, name)), false, name + ' must not exist');
  }
  assert.equal(fs.existsSync(path.join(h.root, 'out', 'result.json')), false);
}

function assertHistoryObserved(h, result) {
  assert.equal(result.observationOnly, true);
  assert.equal(result.replayed, true);
  assert.equal(result.requestId, 'owner-launch-request');
  assert.deepEqual(result.committed, h.previous.result);
  assert.equal(result.observation.runId, h.reservation.runId);
  assert.equal(h.calls.reads, 1);
  assert.deepEqual(h.calls.commits, [h.previous.result]);
  assert.equal(h.calls.observations.length, 1);
  assertHistoryDidNotLaunch(h);
}

async function assertHistoryRefused(h, code) {
  await assert.rejects(launchTask(h.options), { code });
  assert.deepEqual(h.calls.commits, []);
  assert.deepEqual(h.calls.observations, []);
  assertHistoryDidNotLaunch(h);
}

test('owner history scans public event pages and observes the exact retained short receipt', async t => {
  const h = await historicalLaunchFixture(t);
  const earlier = structuredClone(h.event);
  earlier.seq = 10;
  earlier.id = '648352b3-c098-48b8-a466-21b32a188275';
  earlier.details.requestId = 'other-retained-request';
  h.pageFor = ({ afterSeq }) => afterSeq === 0
    ? { items: [earlier], nextSeq: 10, hasMore: true }
    : { items: [h.event], nextSeq: 17, hasMore: false };
  const result = await launchTask(h.options);
  assertHistoryObserved(h, result);
  assert.deepEqual(h.eventQueries, [
    { afterSeq: 0, taskId: 'owner-launch-task', limit: 100 },
    { afterSeq: 10, taskId: 'owner-launch-task', limit: 100 },
  ]);
});

test('owner history observes the original run without current task linkage, lease or command approval', async t => {
  const h = await historicalLaunchFixture(t);
  h.task.run = null;
  h.task.revision = 200;
  h.task.resource = 'current-different-resource';
  h.task.assignmentGeneration = 99;
  h.task.assignment = { id: 'current-different-assignment', generation: 99,
    holder: { ...ACTOR, sessionUuid: 'd464ca66-33fb-47aa-b830-0b84faef5109' },
    expiresAt: '2000-01-01T00:00:00.000Z' };
  delete h.options.profile.runner.commands[h.options.commandRef];
  assert.equal(h.proof.payload.expiresAtMs, 1);
  const result = await launchTask(h.options);
  assertHistoryObserved(h, result);
  assert.equal(result.observation.runId, h.reservation.runId);
  assert.equal(h.task.run, null);
});

test('delegated owner history uses its retained audit without a current grant lookup', async t => {
  const h = await historicalLaunchFixture(t, { delegated: true });
  assert.equal(Object.hasOwn(h.proof.payload, 'grantRevision'), false);
  assert.equal(h.event.details.projectOwner.authorityKind, 'project_owner_delegation');
  const result = await launchTask(h.options);
  assertHistoryObserved(h, result);
  assert.deepEqual(h.eventQueries, [{ afterSeq: 0, taskId: 'owner-launch-task', limit: 100 }]);
});

test('owner history preserves the older full previous.request result format', async t => {
  const h = await historicalLaunchFixture(t);
  h.previous = {
    request: {
      projectId: 'owner-launch-transport', operation: 'launch', targetId: 'owner-launch-task',
      actor: { ...ACTOR }, expectedRevision: 7, assignmentId: 'owner-launch-assignment',
      assignmentGeneration: 2, input: { reservation: structuredClone(h.reservation) },
    },
    result: {
      requestId: 'owner-launch-request', eventSeq: 17,
      task: { ...h.originalTask, revision: 8, state: 'waiting', run: { ...h.reservation, grantId: 'grant-history' } },
    },
  };
  const result = await launchTask(h.options);
  assertHistoryObserved(h, result);
});

test('owner history rejects changed launch operands and original fences, including omitted generation', async t => {
  const cases = [
    ['task revision', h => { h.options.expectedRevision = 8; }],
    ['assignment ID', h => { h.options.assignmentId = 'different-assignment'; }],
    ['assignment generation', h => { h.options.assignmentGeneration = 3; }],
    ['generation presence', h => { delete h.options.assignmentGeneration; }],
    ['policy revision', h => { h.options.expectedPolicyRevision = 20; }],
    ['attempt', h => { h.options.attemptId = 'different-attempt'; }],
    ['command reference', h => { h.options.commandRef = 'different-command.json'; }],
    ['actor text', h => { h.options.actor.name = 'DifferentHistoricalActorName'; }],
  ];
  for (const [label, change] of cases) {
    const h = await historicalLaunchFixture(t);
    change(h);
    await assert.rejects(launchTask(h.options), { code: 'REQUEST_ID_CONFLICT' }, label);
    assert.deepEqual(h.calls.commits, [], label);
    assert.deepEqual(h.calls.observations, [], label);
    assertHistoryDidNotLaunch(h);
  }
});

test('owner history rejects a changed proof, owner audit or lifecycle grant identity', async t => {
  const cases = [
    ['proof', h => { h.proof.signature = 'different-historical-proof'; }],
    ['proof digest', h => { h.event.details.projectOwner.proofDigest = '0'.repeat(64); }],
    ['intent digest', h => { h.event.details.projectOwner.intentDigest = '0'.repeat(64); }],
    ['audit policy', h => { h.event.details.projectOwner.policyRevision = 20; }],
    ['authority kind', h => { h.event.details.projectOwner.authorityKind = 'project_owner_delegation'; }],
    ['grant identity', h => { h.event.details.grantId = 'different-lifecycle-grant'; }],
  ];
  for (const [label, change] of cases) {
    const h = await historicalLaunchFixture(t);
    change(h);
    await assert.rejects(launchTask(h.options), { code: 'REQUEST_ID_CONFLICT' }, label);
    assert.deepEqual(h.calls.commits, [], label);
    assert.deepEqual(h.calls.observations, [], label);
    assertHistoryDidNotLaunch(h);
  }
});

test('owner history refuses a matching request carried by the wrong event envelope', async t => {
  const cases = [
    ['action', h => { h.event.action = 'wait'; }],
    ['actor', h => { h.event.actor.name = 'DifferentEventActor'; }],
    ['before revision', h => { h.event.beforeRevision = 6; }],
    ['after revision', h => { h.event.afterRevision = 9; }],
    ['assignment', h => { h.event.details.assignmentBefore = 'different-assignment'; }],
  ];
  for (const [label, change] of cases) {
    const h = await historicalLaunchFixture(t);
    change(h);
    await assert.rejects(launchTask(h.options), { code: 'REQUEST_ID_CONFLICT' }, label);
    assert.deepEqual(h.calls.commits, [], label);
    assert.deepEqual(h.calls.observations, [], label);
    assertHistoryDidNotLaunch(h);
  }
});

test('an existing run requires retained previous and matching owner event evidence', async t => {
  for (const mode of ['missing previous', 'missing audit', 'only another request', 'missing events surface']) {
    const h = await historicalLaunchFixture(t);
    if (mode === 'missing previous') h.previous = null;
    if (mode === 'missing audit') delete h.event.details.projectOwner;
    if (mode === 'only another request') h.event.details.requestId = 'other-retained-request';
    if (mode === 'missing events surface') delete h.options.store.events;
    await assertHistoryRefused(h, 'PROJECT_OWNER_PROOF_MISMATCH');
  }
});

test('owner history refuses malformed, nonadvancing or cross-task event pages', async t => {
  const cases = [
    ['items shape', h => ({ items: null, nextSeq: 0, hasMore: false })],
    ['wrong next cursor', h => ({ items: [h.event], nextSeq: 18, hasMore: false })],
    ['nonadvancing continuation', h => ({ items: [], nextSeq: 0, hasMore: true })],
    ['wrong project', h => ({ items: [{ ...h.event, projectId: 'different-project' }], nextSeq: 17, hasMore: false })],
    ['wrong task', h => ({ items: [{ ...h.event, taskId: 'different-task' }], nextSeq: 17, hasMore: false })],
    ['descending order', h => ({ items: [
      { ...h.event, seq: 18, details: { ...h.event.details, requestId: 'earlier-other-request' } },
      h.event,
    ], nextSeq: 17, hasMore: false })],
  ];
  for (const [label, page] of cases) {
    const h = await historicalLaunchFixture(t);
    h.pageFor = () => page(h);
    await assert.rejects(launchTask(h.options), { code: 'HELPER_PROTOCOL' }, label);
    assert.deepEqual(h.calls.commits, [], label);
    assert.deepEqual(h.calls.observations, [], label);
    assertHistoryDidNotLaunch(h);
  }
});

test('owner history preserves the original public event-read error without admission retry', async t => {
  const h = await historicalLaunchFixture(t);
  const details = { effect: 'unknown', retryable: false };
  const error = Object.assign(new Error('Historical event-read refusal'), {
    code: 'HISTORY_READ_TEST_REFUSAL', details,
  });
  h.pageFor = () => { throw error; };
  await assert.rejects(launchTask(h.options), value => value === error && value.details === details);
  assert.equal(h.eventQueries.length, 1);
  assert.deepEqual(h.calls.commits, []);
  assert.deepEqual(h.calls.observations, []);
  assertHistoryDidNotLaunch(h);
});

test('legacy historical observation does not acquire an owner-event requirement', async t => {
  const h = await historicalLaunchFixture(t);
  delete h.options.ownerProof;
  delete h.options.expectedPolicyRevision;
  h.pageFor = () => { throw new Error('Legacy history must not request owner event evidence'); };
  const result = await launchTask(h.options);
  assertHistoryObserved(h, result);
  assert.deepEqual(h.eventQueries, []);
});

test('launch intent normalizes only actor UUID and preserves raw public text and default role', t => {
  const f = fixture(t), before = builderFiles(f);
  const rawName = '  Historical Operator  ';
  const rawRole = '  Independent Role  ';
  const rawRequestId = '  original public request  ';
  const intent = buildLaunchOwnerIntent(builderOptions(f, {
    requestId: rawRequestId,
    actor: { sessionUuid: ACTOR.sessionUuid.toUpperCase(), name: rawName, role: rawRole,
      callerOnly: 'must-not-be-signed' },
  }));
  assert.deepEqual(intent.actor, { sessionUuid: ACTOR.sessionUuid, name: rawName, role: rawRole });
  assert.equal(intent.requestId, rawRequestId);
  assert.equal(intent.operands.input.reservation.initiatingSessionId, ACTOR.sessionUuid);
  const defaultRole = buildLaunchOwnerIntent(builderOptions(f, {
    actor: { sessionUuid: ACTOR.sessionUuid.toUpperCase(), name: rawName },
  }));
  assert.deepEqual(defaultRole.actor, { sessionUuid: ACTOR.sessionUuid, name: rawName, role: null });
  assertBuilderReadOnly(f, before);
});


test('owner history keeps its selected project and run across budget, receipt and commit callbacks', async t => {
  const h = await historicalLaunchFixture(t);
  const originalProfile = h.options.profile;
  const originalTask = h.options.task;
  const originalRun = originalTask.run;
  const selectedRoot = h.root;
  const selectedProjectId = originalProfile.projectId;
  const selectedTaskId = originalTask.id;
  const selectedRunId = h.reservation.runId;
  const commitRetarget = path.join(selectedRoot, 'missing-root-after-commit');
  let budgetCalls = 0;
  h.options.operationContext = {
    remainingMs() {
      if (budgetCalls++ === 0) {
        originalProfile.projectId = 'changed-project-during-budget';
        originalProfile.root = path.join(selectedRoot, 'missing-root-after-budget');
        originalTask.id = 'changed-task-during-budget';
        originalRun.runId = 'run-' + '0'.repeat(64);
        originalRun.receiptRef = '.nomera-shift/operations/changed-budget/reservation.json';
      }
      return 60000;
    },
  };
  const getRequest = h.options.store.getRequest;
  h.options.store.getRequest = id => {
    originalProfile.projectId = 'changed-project-during-receipt';
    originalProfile.root = path.join(selectedRoot, 'missing-root-after-receipt');
    originalTask.id = 'changed-task-during-receipt';
    originalRun.commandDigest = '0'.repeat(64);
    originalRun.attemptId = 'changed-attempt-during-receipt';
    return getRequest(id);
  };
  const onCommitted = h.options.onCommitted;
  h.options.onCommitted = (value, metadata) => {
    onCommitted(value, metadata);
    originalProfile.root = commitRetarget;
  };
  const result = await launchTask(h.options);
  assertHistoryObserved(h, result);
  assert.equal(result.observation.runId, selectedRunId);
  assert.equal(result.committed.projectId, selectedProjectId);
  assert.deepEqual(h.eventQueries, [{ afterSeq: 0, taskId: selectedTaskId, limit: 100 }]);
  assert.equal(budgetCalls > 0, true);
  assert.equal(originalTask.id, 'changed-task-during-receipt');
  assert.equal(originalRun.attemptId, 'changed-attempt-during-receipt');
  assert.equal(originalProfile.root, commitRetarget);
  assert.equal(fs.existsSync(commitRetarget), false);
});

test('full retained owner metadata must match proof and policy even when its event is unchanged', async t => {
  for (const variant of ['valid', 'proofDigest', 'expectedPolicyRevision']) {
    const h = await historicalLaunchFixture(t);
    const unchangedEvent = structuredClone(h.event);
    const unchangedProof = structuredClone(h.proof);
    const projectOwner = {
      proofDigest: historyDigest(h.proof),
      expectedPolicyRevision: 19,
      ownerId: ACTOR.sessionUuid,
      ownerBindingRevision: 3,
      grantId: null,
    };
    if (variant === 'proofDigest') projectOwner.proofDigest = '0'.repeat(64);
    if (variant === 'expectedPolicyRevision') projectOwner.expectedPolicyRevision = 20;
    h.previous = {
      request: {
        projectId: 'owner-launch-transport', operation: 'launch', targetId: 'owner-launch-task',
        actor: { ...ACTOR }, expectedRevision: 7, assignmentId: 'owner-launch-assignment',
        assignmentGeneration: 2, input: { reservation: structuredClone(h.reservation) },
        projectOwner,
      },
      result: {
        requestId: 'owner-launch-request', eventSeq: 17,
        task: { ...h.originalTask, revision: 8, state: 'waiting',
          run: { ...h.reservation, grantId: 'grant-history' } },
      },
    };
    if (variant === 'valid') {
      const result = await launchTask(h.options);
      assertHistoryObserved(h, result);
    } else {
      await assertHistoryRefused(h, 'REQUEST_ID_CONFLICT');
    }
    assert.deepEqual(h.event, unchangedEvent, variant);
    assert.deepEqual(h.proof, unchangedProof, variant);
  }
});


// schema7 short receipt values are accepted-history contract doubles. They
// retain the native canonical-request digest and owner evidence, not authority.
function retainShortOwnerReceipt(h) {
  const projectOwner = {
    proofDigest: historyDigest(h.proof),
    expectedPolicyRevision: 19,
    ownerId: h.proof.payload.ownerId,
    ownerBindingRevision: 3,
    grantId: h.proof.payload.kind === 'grant' ? h.proof.payload.grantId : null,
  };
  const originalRequest = {
    projectId: 'owner-launch-transport', operation: 'launch', targetId: 'owner-launch-task',
    actor: { ...ACTOR }, expectedRevision: 7, assignmentId: 'owner-launch-assignment',
    assignmentGeneration: 2,
    input: { reservation: structuredClone(h.expectedIntent.operands.input.reservation) },
    projectOwner,
  };
  Object.assign(h.receipt, {
    digest: historyDigest(originalRequest), revision: 8, eventSeq: 17,
    at: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-02T00:00:00.000Z',
    projectOwner,
  });
  h.previous = {
    requestId: h.receipt.requestId, digest: h.receipt.digest, operation: 'launch',
    at: h.receipt.at, expiresAt: h.receipt.expiresAt, result: h.receipt,
  };
  return h.receipt;
}

test('short owner receipt binds direct and delegated evidence to the original request', async t => {
  for (const delegated of [false, true]) {
    const h = await historicalLaunchFixture(t, { delegated });
    const receipt = retainShortOwnerReceipt(h);
    const unchanged = structuredClone(receipt);
    h.task.run = null;
    h.task.revision = 200;
    h.task.assignment = { id: 'current-different-assignment', generation: 99,
      holder: { ...ACTOR }, expiresAt: '2000-01-01T00:00:00.000Z' };
    h.task.assignmentGeneration = 99;
    delete h.options.profile.runner.commands[h.options.commandRef];
    const result = await launchTask(h.options);
    assertHistoryObserved(h, result);
    assert.deepEqual(receipt, unchanged);
    assert.equal(result.committed, receipt);
    assert.deepEqual(h.eventQueries, [{ afterSeq: 0, taskId: 'owner-launch-task', limit: 100 }]);
    assert.notEqual(receipt.projectOwner.grantId, receipt.result.grantId);
  }
});

test('short owner receipt rejects changed or malformed owner projection with an unchanged event', async t => {
  const cases = [
    ['proof digest', value => { value.projectOwner.proofDigest = '0'.repeat(64); }],
    ['policy revision', value => { value.projectOwner.expectedPolicyRevision = 20; }],
    ['owner identity', value => { value.projectOwner.ownerId = '69fb99c3-4465-4456-8b76-e72835853666'; }],
    ['owner binding', value => { value.projectOwner.ownerBindingRevision = 4; }],
    ['owner grant', value => { value.projectOwner.grantId = 'different-owner-grant'; }],
    ['missing field', value => { delete value.projectOwner.proofDigest; }],
    ['extra field', value => { value.projectOwner.extra = true; }],
    ['null projection', value => { value.projectOwner = null; }],
    ['undefined projection', value => { value.projectOwner = undefined; }],
    ['array projection', value => { value.projectOwner = []; }],
  ];
  for (const [label, change] of cases) {
    const h = await historicalLaunchFixture(t);
    const receipt = retainShortOwnerReceipt(h);
    const unchangedEvent = structuredClone(h.event);
    change(receipt);
    await assert.rejects(launchTask(h.options), { code: 'REQUEST_ID_CONFLICT' }, label);
    assert.deepEqual(h.event, unchangedEvent, label);
    assert.deepEqual(h.calls.commits, [], label);
    assert.deepEqual(h.calls.observations, [], label);
    assertHistoryDidNotLaunch(h);
  }
});

test('short owner receipt requires the canonical request digest rather than proof or intent digest', async t => {
  for (const variant of ['missing', 'different', 'proof', 'intent']) {
    const h = await historicalLaunchFixture(t);
    const receipt = retainShortOwnerReceipt(h);
    if (variant === 'missing') delete receipt.digest;
    if (variant === 'different') receipt.digest = '0'.repeat(64);
    if (variant === 'proof') receipt.digest = historyDigest(h.proof);
    if (variant === 'intent') receipt.digest = historyDigest(h.expectedIntent);
    await assertHistoryRefused(h, 'REQUEST_ID_CONFLICT');
  }
});

test('short owner receipt revision and event sequence must identify its matching launch event', async t => {
  for (const field of ['revision', 'eventSeq']) {
    for (const value of [undefined, null, 99]) {
      const h = await historicalLaunchFixture(t);
      const receipt = retainShortOwnerReceipt(h);
      if (value === undefined) delete receipt[field];
      else receipt[field] = value;
      await assertHistoryRefused(h, 'REQUEST_ID_CONFLICT');
    }
  }
});

test('short owner receipt evidence does not replace the required launch event and audit', async t => {
  for (const variant of ['no event', 'no events surface', 'no audit']) {
    const h = await historicalLaunchFixture(t);
    retainShortOwnerReceipt(h);
    if (variant === 'no event') h.pageFor = () => ({ items: [], nextSeq: 0, hasMore: false });
    if (variant === 'no events surface') delete h.options.store.events;
    if (variant === 'no audit') delete h.event.details.projectOwner;
    await assertHistoryRefused(h, 'PROJECT_OWNER_PROOF_MISMATCH');
  }
});


test('deep owner proof stays detached and frozen through the public launch capture', async t => {
  const f = fixture(t), proof = signedData();
  const leaf = { list: [0, { ok: true }], value: 'original' };
  const depth = 12000;
  let deep = leaf;
  for (let i = 0; i < depth; i += 1) deep = i % 2 === 0 ? { n: deep } : [deep];
  proof.payload.deep = deep;
  const originalCanonical = canonicalJson(proof, { maxBytes: 64 * 1024 });
  assert.ok(Buffer.byteLength(originalCanonical, 'utf8') < 64 * 1024);
  const callerContainers = new Set();
  const callerPending = [proof];
  while (callerPending.length) {
    const item = callerPending.pop();
    if (item !== null && typeof item === 'object') {
      callerContainers.add(item);
      assert.equal(Object.isFrozen(item), false);
      for (const child of Object.values(item)) callerPending.push(child);
    }
  }
  f.options.ownerProof = proof;
  f.options.expectedPolicyRevision = 19;
  f.beforeRead(() => {
    assert.equal(canonicalJson(proof, { maxBytes: 64 * 1024 }), originalCanonical);
    leaf.value = 'changed-during-read';
    proof.payload.ownerId = 'changed-during-read';
  });
  const originalReservationCallback = f.options.onReservation;
  f.options.onReservation = reservation => {
    originalReservationCallback(reservation);
    leaf.list.push('changed-during-reservation');
    proof.payload.deep = null;
  };
  await assert.rejects(launchTask(f.options), error => error === f.refusal);
  const context = assertOriginalFences(f);
  assert.equal(f.calls.reads, 1);
  assert.equal(context.expectedPolicyRevision, 19);
  assert.equal(canonicalJson(context.ownerProof, { maxBytes: 64 * 1024 }), originalCanonical);
  const capturedPending = [context.ownerProof];
  let capturedContainers = 0;
  while (capturedPending.length) {
    const item = capturedPending.pop();
    if (item !== null && typeof item === 'object') {
      capturedContainers += 1;
      assert.equal(callerContainers.has(item), false);
      assert.equal(Object.isFrozen(item), true);
      for (const child of Object.values(item)) capturedPending.push(child);
    }
  }
  assert.equal(capturedContainers, callerContainers.size);
  for (const item of callerContainers) assert.equal(Object.isFrozen(item), false);
  let capturedLeaf = context.ownerProof.payload.deep;
  for (let i = depth - 1; i >= 0; i -= 1) {
    assert.equal(Array.isArray(capturedLeaf), i % 2 !== 0);
    capturedLeaf = i % 2 === 0 ? capturedLeaf.n : capturedLeaf[0];
  }
  assert.equal(capturedLeaf.value, 'original');
  assert.deepEqual(capturedLeaf.list, [0, { ok: true }]);
  assert.throws(() => { capturedLeaf.value = 'tampered'; }, TypeError);
  assert.throws(() => capturedLeaf.list.push('tampered'), TypeError);
  assert.equal(leaf.value, 'changed-during-read');
  assert.deepEqual(leaf.list, [0, { ok: true }, 'changed-during-reservation']);
  assert.equal(proof.payload.deep, null);
  assert.equal(proof.payload.ownerId, 'changed-during-read');
});

test('short receipt owner history preserves conflict refusal when its retained result disappears', async t => {
  for (const variant of ['missing', 'null']) {
    const h = await historicalLaunchFixture(t);
    const unchangedEvent = structuredClone(h.event);
    const unchangedProof = structuredClone(h.proof);
    // Supply the original receipt to the initial reservation checks, then
    // leave a genuinely missing/null result for the owner-history field read.
    Object.defineProperty(h.previous, 'result', {
      configurable: true,
      enumerable: true,
      get() {
        delete h.previous.result;
        if (variant === 'null') h.previous.result = null;
        return h.receipt;
      },
    });
    await assertHistoryRefused(h, 'REQUEST_ID_CONFLICT');
    assert.equal(Object.hasOwn(h.previous, 'result'), variant === 'null', variant);
    if (variant === 'null') assert.equal(h.previous.result, null);
    assert.deepEqual(h.eventQueries, [{ afterSeq: 0, taskId: 'owner-launch-task', limit: 100 }]);
    assert.deepEqual(h.event, unchangedEvent, variant);
    assert.deepEqual(h.proof, unchangedProof, variant);
  }
});
