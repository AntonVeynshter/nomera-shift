import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';


// Use only after a fresh fixture mutation. Replays retain their original short
// receipt; this separate read is never an original request or historical DTO.
function freshTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

const person = name => ({ sessionUuid: randomUUID(), name });
const technicalAuthority = ({ action }) => action === 'finish' ? true : undefined;
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}), ...extra,
});

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'shift-store-test-'));
  const dbPath = join(dir, 'beads');
  const settings = { dbPath, projectId: 'fixture-project', ...beadsOptions(), ...options };
  const stores = [];
  const open = more => { const s = openStore({ ...settings, ...more }); stores.push(s); return s; };
  t.after(() => {
    for (const s of stores) { try { s.close(); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  });
  const store = open({ initialize: true });
  const actor = person('First worker');
  const task = freshTask(store, store.createTask({ title: 'Synthetic task', acceptance: 'Match a fixture artifact.' }, context(actor)));
  return { store, open, settings, actor, task };
}

test('first trusted started identity remains pinned through unknown and rejects a different process', t => {
  const f = fixture(t, { verifyInspection: () => true });
  let task = freshTask(f.store, f.store.claimTask(f.task.id, {}, context(f.actor, f.task)));
  const reserved = { runnerKind: 'fixture', runnerId: 'fixture-runner', processId: null, startFingerprint: null };
  task = freshTask(f.store, f.store.waitTask(task.id, { run: { runId: 'fixture-run', instance: reserved }, nextAction: 'Inspect.', release: false }, context(f.actor, task)));
  const instance = { ...reserved, processId: 123, startFingerprint: 'process-A' };
  task = freshTask(f.store, f.store.resumeTask(task.id, { inspection: { runId: 'fixture-run', state: 'running', instance } }, context(f.actor, task)));
  assert.deepEqual(task.run.instance, instance);
  task = freshTask(f.store, f.store.resumeTask(task.id, { inspection: { runId: 'fixture-run', state: 'unknown', instance: reserved } }, context(f.actor, task)));
  assert.deepEqual(task.run.instance, instance);
  const wrong = { runId: 'fixture-run', state: 'completed', instance: { ...instance, processId: 456, startFingerprint: 'process-B' } };
  assert.throws(() => f.store.resumeTask(task.id, { inspection: wrong }, context(f.actor, task)), { code: 'RUN_IDENTITY_MISMATCH' });
  assert.equal(f.store.getTask(task.id).revision, task.revision);
  task = freshTask(f.store, f.store.resumeTask(task.id, { inspection: { runId: 'fixture-run', state: 'completed', instance } }, context(f.actor, task)));
  assert.equal(task.run.state, 'completed');
  assert.deepEqual(task.run.instance, instance);
});

test('trusted wait and resume retain factual confirmation time and proof independently from observations, reads and lease', t => {
  let clock = 2000000000000;
  const f = fixture(t, { now: () => clock, authorize: technicalAuthority, verifyInspection: () => true, verifyEvidence: () => true });
  let task = freshTask(f.store, f.store.createTask({ title: 'Confirmed operation fixture', acceptance: 'Fixture hash.', resource: 'exclusive-fixture' }, context(f.actor)));
  assert.equal(task.lastConfirmed, null);
  task = freshTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  const expiry = task.assignment.expiresAt;
  const run = { runId: 'confirmation-run', resourceId: 'exclusive-fixture', receiptRef: 'receipt:confirmation-run' };
  const inspection = { ...run, state: 'running', startedAt: new Date(clock - 10000).toISOString(), observedAt: new Date(clock - 500).toISOString() };
  const noVerifier = f.open({ verifyInspection: undefined });
  assert.throws(() => noVerifier.waitTask(task.id, { run, inspection, nextAction: 'Inspect the existing operation.', release: false }, context(f.actor, task)), { code: 'INSPECTION_UNVERIFIED' });
  assert.equal(f.store.getTask(task.id).run, null);
  assert.throws(() => f.store.waitTask(task.id, { run: { ...run, resourceId: 'other-resource' }, inspection, nextAction: 'Inspect.', release: false }, context(f.actor, task)), { code: 'RESOURCE_MISMATCH' });
  task = freshTask(f.store, f.store.waitTask(task.id, { run, inspection, nextAction: 'Inspect the existing operation.', release: false }, context(f.actor, task)));
  assert.equal(task.lastConfirmed.action, 'operation_running');
  assert.equal(task.lastConfirmed.factualAt, inspection.startedAt);
  assert.equal(task.lastConfirmed.observedAt, inspection.observedAt);
  assert.equal(task.lastConfirmed.recordedAt, new Date(clock).toISOString());
  assert.equal(task.lastConfirmed.evidence, run.receiptRef);
  assert.equal(task.lastVerified, null);
  const confirmed = task.lastConfirmed;
  clock += 1000;
  task = freshTask(f.store, f.store.commentTask(task.id, { text: 'An ordinary note is not new process evidence.' }, context(f.actor, task)));
  assert.deepEqual(f.store.getTask(task.id).lastConfirmed, confirmed);
  task = freshTask(f.store, f.store.resumeTask(task.id, { inspection: { ...run, state: 'unknown', observedAt: new Date(clock).toISOString() } }, context(f.actor, task)));
  assert.deepEqual(task.lastConfirmed, confirmed);
  assert.equal(task.blocker, 'reconciliation_required');
  assert.equal(task.assignment.expiresAt, expiry);
  clock += 1000;
  task = freshTask(f.store, f.store.resumeTask(task.id, { inspection: { ...run, state: 'completed', observedAt: new Date(clock).toISOString() } }, context(f.actor, task)));
  assert.equal(task.lastConfirmed.factualAt, null, 'a missing factual timestamp must remain unknown');
  const finishedAt = new Date(clock - 750).toISOString();
  task = freshTask(f.store, f.store.resumeTask(task.id, { inspection: { ...run, state: 'completed', finishedAt, observedAt: new Date(clock).toISOString() } }, context(f.actor, task)));
  assert.equal(task.lastConfirmed.action, 'operation_completed');
  assert.equal(task.lastConfirmed.factualAt, finishedAt);
  clock += 1000;
  task = freshTask(f.store, f.store.finishTask(task.id, { verification: { ref: 'verification:fixture-proof' } }, context(f.actor, task)));
  assert.equal(task.lastConfirmed.action, 'technical_acceptance');
  assert.equal(task.lastConfirmed.factualAt, new Date(clock).toISOString());
  assert.equal(task.lastConfirmed.evidence, 'verification:fixture-proof');
  assert.equal(task.run.inspection.finishedAt, finishedAt, 'technical acceptance must not overwrite process completion time');
  assert.equal(task.assignment.expiresAt, expiry);
});

function childClaim(settings, task, actor) {
  const ctx = context(actor, task);
  const child = fork(fileURLToPath(new URL('./claim-worker.mjs', import.meta.url)),
    [settings.dbPath, settings.projectId, task.id, JSON.stringify(ctx),
      JSON.stringify({ helperPath: settings.helperPath, helperSha256: settings.helperSha256 })],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let response, stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  child.on('message', msg => {
    if (msg.stage === 'ready') readyResolve(msg);
    if (msg.stage === 'result') response = msg;
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', error => { readyReject(error); reject(error); });
    child.once('exit', code => {
      if (code !== 0 || !response) {
        const error = new Error(`child exited ${code}: ${stderr}`);
        readyReject(error); reject(error);
      } else resolve(response);
    });
  });
  return { child, ready, done, ctx };
}

test('different tasks race for one exclusive resource; unresolved runs keep it across release and expiry', { timeout: 60000 }, async t => {
  const f = fixture(t, { verifyInspection: () => true, authorize: () => true });
  const resource = 'shared-fixture-resource';
  const aTask = freshTask(f.store, f.store.createTask({ title: 'Resource contender A', acceptance: 'Fixture result.', resource, priority: 0 }, context(f.actor)));
  const bTask = freshTask(f.store, f.store.createTask({ title: 'Resource contender B', acceptance: 'Fixture result.', resource, priority: 0 }, context(f.actor)));
  const aActor = person('Resource worker A'), bActor = person('Resource worker B');
  const recommendation = f.store.nextTask({ resource });
  assert.ok([aTask.id, bTask.id].includes(recommendation.id));
  assert.match(recommendation.selectionReason, /dependencies=completed; resource=available_for_this_task/);
  assert.equal(f.store.getTask(recommendation.id).selectionReason, undefined, 'recommendation metadata is not task state');
  const a = childClaim(f.settings, aTask, aActor), b = childClaim(f.settings, bTask, bActor);
  t.after(() => { a.child.kill(); b.child.kill(); });
  const ready = await Promise.all([a.ready, b.ready]);
  assert.notEqual(ready[0].pid, ready[1].pid);
  a.child.send('go'); b.child.send('go');
  const outcomes = await Promise.all([a.done, b.done]);
  assert.equal(outcomes.filter(item => item.ok).length, 1);
  assert.equal(outcomes.find(item => !item.ok).code, 'RESOURCE_BUSY');
  const winnerIndex = outcomes.findIndex(item => item.ok);
  const winnerActor = [aActor, bActor][winnerIndex];
  let winner = f.store.getTask([aTask, bTask][winnerIndex].id);
  const loser = f.store.getTask([aTask, bTask][1 - winnerIndex].id);
  assert.equal(loser.revision, 1);
  assert.equal(f.store.nextTask({ resource }), null);
  const run = { runId: 'exclusive-operation', resourceId: resource, receiptRef: 'receipt:exclusive-operation' };
  winner = freshTask(f.store, f.store.waitTask(winner.id, { run, inspection: { ...run, state: 'running' }, nextAction: 'Inspect the same operation.', release: true }, context(winnerActor, winner)));
  assert.equal(winner.assignment, null);
  assert.throws(() => f.store.claimTask(loser.id, {}, context(f.actor, loser)), { code: 'RESOURCE_BUSY' });
  assert.equal(f.store.nextTask({ resource }).id, winner.id, 'the same task remains eligible to observe its own operation');
  const successor = person('Resource successor');
  winner = freshTask(f.store, f.store.claimTask(winner.id, {}, context(successor, winner)));
  winner = freshTask(f.store, f.store.resumeTask(winner.id, { inspection: { ...run, state: 'unknown' } }, context(successor, winner)));
  const later = f.open({ now: () => Date.now() + 7200000 });
  assert.equal(later.nextTask({ resource }), null, 'expiry does not release an unresolved operation');
  assert.throws(() => later.claimTask(loser.id, {}, context(f.actor, loser)), { code: 'RESOURCE_BUSY' });
  const unconstrained = freshTask(later, later.claimTask(f.task.id, {}, context(f.actor, f.task)));
  assert.equal(unconstrained.resource, null, 'a null resource is unconstrained');
  assert.throws(() => later.claimTask(winner.id, {}, context(successor, winner)), { code: 'ASSIGNMENT_EXPIRED' });
  winner = freshTask(later, later.takeoverTask(winner.id, {
    reason: 'Reconcile the retained operation after assignment expiry.', nextAction: 'Inspect the same operation.',
  }, context(successor, winner)));
  winner = freshTask(later, later.resumeTask(winner.id, { inspection: { ...run, state: 'completed' } }, context(successor, winner)));
  winner = freshTask(later, later.waitTask(winner.id, { run, nextAction: 'Verify the completed artifact.', release: true }, context(successor, winner)));
  assert.equal(winner.run.state, 'completed');
  assert.equal(winner.assignment, null);
  const acquired = freshTask(later, later.claimTask(loser.id, {}, context(f.actor, loser)));
  assert.equal(acquired.assignment.holder.sessionUuid, f.actor.sessionUuid, 'a terminal run without an active assignment frees the resource');
});

test('two independent processes claim one revision: exactly one assignment commits', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const a = childClaim(f.settings, f.task, f.actor);
  const b = childClaim(f.settings, f.task, person('Second worker'));
  t.after(() => { a.child.kill(); b.child.kill(); });
  const ready = await Promise.all([a.ready, b.ready]);
  assert.notEqual(ready[0].pid, ready[1].pid);
  a.child.send('go'); b.child.send('go');
  const outcomes = await Promise.all([a.done, b.done]);
  assert.equal(outcomes.filter(x => x.ok).length, 1);
  assert.equal(outcomes.find(x => !x.ok).code, 'REVISION_CONFLICT');
  const current = f.store.getTask(f.task.id);
  assert.equal(current.revision, 2);
  assert.equal(current.assignmentGeneration, 1);
  assert.equal(f.store.events({}).items.filter(x => x.action === 'claim').length, 1);
});

test('a fresh client recovers a committed request after the first response is lost', async t => {
  const f = fixture(t);
  const a = childClaim(f.settings, f.task, f.actor);
  t.after(() => a.child.kill());
  await a.ready;
  a.child.send('go');
  await a.done; // Discard the first result rather than using it as a handoff.
  const successor = f.open();
  const receipt = successor.getRequest(a.ctx.requestId);
  assert.equal(a.ctx.expectedRevision, 1);
  const originalRequest = { projectId: f.settings.projectId, operation: 'claim', targetId: f.task.id,
    actor: { ...a.ctx.actor, role: a.ctx.actor.role ?? null }, expectedRevision: a.ctx.expectedRevision,
    assignmentId: a.ctx.assignmentId, assignmentGeneration: a.ctx.assignmentGeneration, input: {} };
  const originalDigest = createHash('sha256').update(canonicalJSON(originalRequest)).digest('hex');
  assert.equal(receipt.digest, originalDigest);
  assert.equal(receipt.result.digest, originalDigest);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  const replay = successor.claimTask(f.task.id, {}, a.ctx);
  assert.deepEqual(replay, receipt.result);
  assert.equal(successor.getTask(f.task.id).revision, 2);
  assert.equal(successor.events({}).items.filter(x => x.action === 'claim').length, 1);
});

test('sparse dependencies cannot replay a create request committed with an empty list', t => {
  const f = fixture(t);
  const input = { id: 'empty-dependencies', title: 'Empty dependency intent',
    acceptance: 'Preserve the original create intent.', dependencies: [] };
  const ctx = context(f.actor);
  const created = f.store.createTask(input, ctx, { includeOutcome: true });
  assert.equal(created.replayed, false);
  const task = freshTask(f.store, created.result);
  const requestBefore = f.store.getRequest(ctx.requestId);
  const eventsBefore = f.store.events({ limit: 1000 }).items;

  assert.throws(() => f.store.createTask({ ...input, dependencies: new Array(1) }, ctx,
    { includeOutcome: true }), { code: 'INVALID_INPUT' });
  assert.deepEqual(f.store.getTask(task.id), task);
  assert.deepEqual(f.store.getRequest(ctx.requestId), requestBefore);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsBefore);

  const replay = f.store.createTask(input, ctx, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, created.result);
  assert.deepEqual(f.store.getTask(task.id), task);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsBefore);
});

test('fresh sparse dependencies refuse without effects and leave the request ID usable', t => {
  const f = fixture(t);
  const input = { id: 'sparse-dependencies', title: 'Sparse dependency refusal',
    acceptance: 'Refuse before creating a task.', dependencies: new Array(1) };
  const ctx = context(f.actor);
  const eventsBefore = f.store.events({ limit: 1000 }).items;

  assert.throws(() => f.store.createTask(input, ctx), { code: 'INVALID_INPUT' });
  assert.throws(() => f.store.getTask(input.id), { code: 'TASK_NOT_FOUND' });
  assert.equal(f.store.getRequest(ctx.requestId), null);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsBefore);

  const valid = { ...input, dependencies: [f.task.id] };
  const created = f.store.createTask(valid, ctx, { includeOutcome: true });
  assert.equal(created.replayed, false);
  const task = freshTask(f.store, created.result);
  assert.deepEqual(task.dependencies, [f.task.id]);
  assert.deepEqual(f.store.getRequest(ctx.requestId).result, created.result);
  const eventsAfter = f.store.events({ limit: 1000 }).items;
  assert.deepEqual(eventsAfter.slice(0, eventsBefore.length), eventsBefore);
  assert.deepEqual(eventsAfter.slice(eventsBefore.length).map(event => [event.action, event.taskId]),
    [['create', input.id]]);
});

test('request ID reused with changed payload is rejected without another write', t => {
  const f = fixture(t);
  const ctx = context(f.actor, f.task);
  f.store.commentTask(f.task.id, { text: 'Original request.' }, ctx);
  assert.throws(() => f.store.commentTask(f.task.id, { text: 'Different request.' }, ctx), { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(f.store.getTask(f.task.id).comments.length, 1);
  assert.equal(f.store.events({}).items.length, 2);
});

test('the previous holder cannot finish after handoff, even after reading the new revision', t => {
  const f = fixture(t, { authorize: technicalAuthority, verifyEvidence: () => true });
  const a = freshTask(f.store, f.store.claimTask(f.task.id, {}, context(f.actor, f.task)));
  const oldContext = context(f.actor, a);
  const bActor = person('Successor');
  const b = freshTask(f.store, f.store.transferTask(a.id, { to: bActor, reason: 'Explicit fixture handoff.' }, context(f.actor, a)));
  const proof = { verification: { ref: 'fixture-proof:one' } };
  assert.notEqual(b.assignment.id, a.assignment.id);
  assert.equal(b.assignmentGeneration, 2);
  assert.throws(() => f.store.finishTask(a.id, proof, oldContext), { code: 'REVISION_CONFLICT' });
  assert.throws(() => f.store.finishTask(a.id, proof, context(f.actor, b, { assignmentId: a.assignment.id })), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => f.store.finishTask(a.id, proof, context(f.actor, b)), { code: 'STALE_ASSIGNMENT' });
  assert.equal(freshTask(f.store, f.store.finishTask(b.id, proof, context(bActor, b))).state, 'completed');
});

test('reading a question does not resolve it or prolong the lease', t => {
  let clock = 2000000000000;
  const f = fixture(t, { now: () => clock, authorize: technicalAuthority, verifyEvidence: () => true });
  let task = freshTask(f.store, f.store.claimTask(f.task.id, {}, context(f.actor, f.task)));
  const expiry = task.assignment.expiresAt;
  task = freshTask(f.store, f.store.commentTask(task.id, { kind: 'question', text: 'Has the fixture checksum been agreed?' }, context(f.actor, task)));
  const id = task.comments[0].id;
  clock += 1000;
  task = freshTask(f.store, f.store.markQuestionRead(task.id, id, context(f.actor, task)));
  assert.equal(task.comments[0].id, id);
  assert.equal(task.comments[0].resolved, false);
  assert.equal(task.comments[0].readBy[0].sessionUuid, f.actor.sessionUuid);
  assert.equal(task.assignment.expiresAt, expiry);
  assert.throws(() => f.store.finishTask(task.id, { verification: { ref: 'fixture-proof:one' } }, context(f.actor, task)), { code: 'OPEN_QUESTIONS' });
  task = freshTask(f.store, f.store.resolveQuestion(task.id, id, { resolution: 'Yes; reference recorded in fixture.' }, context(f.actor, task)));
  assert.equal(task.comments[0].resolved, true);
  assert.equal(task.assignment.expiresAt, expiry);
});

test('client clocks shifted by plus or minus five minutes do not determine lease times', t => {
  const clock = 2000000000000;
  const f = fixture(t, { now: () => clock, leaseMs: 30000 });
  const first = freshTask(f.store, f.store.claimTask(f.task.id, { timestamp: clock - 300000, clockSkewMs: -300000 },
    context(f.actor, f.task, { timestamp: clock - 300000, clockSkewMs: -300000 })));
  const secondTask = freshTask(f.store, f.store.createTask({ title: 'Second fixture', acceptance: 'Fixture check.' }, context(f.actor)));
  const second = freshTask(f.store, f.store.claimTask(secondTask.id, { timestamp: clock + 300000, clockSkewMs: 300000 },
    context(f.actor, secondTask, { timestamp: clock + 300000, clockSkewMs: 300000 })));
  assert.equal(first.assignment.claimedAt, new Date(clock).toISOString());
  assert.equal(first.assignment.expiresAt, new Date(clock + 30000).toISOString());
  assert.equal(first.assignment.claimedAt, second.assignment.claimedAt);
  assert.equal(first.assignment.expiresAt, second.assignment.expiresAt);
});

test('wait release changes assignment generation and unknown resume requires reconciliation without launch admission', t => {
  let inspected = 0, launchAdmissions = 0;
  const f = fixture(t, { authorize: technicalAuthority, verifyInspection: () => { inspected++; return true; },
    verifyLaunch: () => { launchAdmissions++; return true; }, verifyEvidence: () => true });
  let task = freshTask(f.store, f.store.claimTask(f.task.id, {}, context(f.actor, f.task)));
  const oldId = task.assignment.id;
  task = freshTask(f.store, f.store.waitTask(task.id, { run: { runId: 'fixture-run' }, nextAction: 'Inspect the existing run.', release: true }, context(f.actor, task)));
  assert.equal(task.assignment, null);
  assert.equal(task.assignmentGeneration, 2);
  const successor = person('Successor');
  task = freshTask(f.store, f.store.claimTask(task.id, {}, context(successor, task)));
  assert.equal(task.assignmentGeneration, 3);
  assert.notEqual(task.assignment.id, oldId);
  task = freshTask(f.store, f.store.resumeTask(task.id, { inspection: { runId: 'fixture-run', state: 'unknown' } }, context(successor, task)));
  assert.equal(inspected, 1);
  assert.equal(task.run.runId, 'fixture-run');
  assert.equal(task.state, 'blocked');
  assert.equal(task.blocker, 'reconciliation_required');
  assert.equal(launchAdmissions, 0);
  assert.equal(task.run.launchGrant, undefined);
  assert.equal(f.store.events({}).items.some(event => event.action === 'launch'), false);
  assert.throws(() => f.store.finishTask(task.id, { verification: { ref: 'fixture-proof:one' } }, context(successor, task)), { code: 'TASK_BLOCKED' });
});

test('finish and resume reject self-asserted evidence when trusted hooks are absent', t => {
  const f = fixture(t, { authorize: technicalAuthority });
  let task = freshTask(f.store, f.store.claimTask(f.task.id, {}, context(f.actor, f.task)));
  const proofWithoutAuthority = f.open({ authorize: undefined, verifyEvidence: () => true });
  assert.throws(() => proofWithoutAuthority.finishTask(task.id, { verification: { ref: 'valid-proof' } }, context(f.actor, task)), { code: 'NOT_AUTHORIZED' });
  assert.throws(() => f.store.finishTask(task.id, { verification: { ref: 'fake-proof', passed: true, trusted: true } }, context(f.actor, task)), { code: 'EVIDENCE_UNVERIFIED' });
  assert.equal(f.store.getTask(task.id).revision, task.revision);
  task = freshTask(f.store, f.store.waitTask(task.id, { run: { runId: 'fixture-run' }, nextAction: 'Inspect.', release: false }, context(f.actor, task)));
  assert.throws(() => f.store.resumeTask(task.id, { inspection: { runId: 'fixture-run', state: 'completed', trusted: true } }, context(f.actor, task)), { code: 'INSPECTION_UNVERIFIED' });
});

test('technical and author acceptance are separate events with separate authority', t => {
  const f = fixture(t, { authorize: technicalAuthority, verifyEvidence: () => true });
  const created = freshTask(f.store, f.store.createTask({ title: 'Author criterion', acceptance: { criterion: 'Owner judges this result.', requiresAuthorAcceptance: true } }, context(f.actor)));
  let task = freshTask(f.store, f.store.claimTask(created.id, {}, context(f.actor, created)));
  task = freshTask(f.store, f.store.finishTask(task.id, { verification: { ref: 'fixture-proof:one' } }, context(f.actor, task)));
  assert.equal(task.state, 'awaiting_author');
  const input = { decision: 'accepted', evidence: 'fixture-owner-order:one' };
  assert.throws(() => f.store.recordAuthorAcceptance(task.id, input, context(f.actor, task)), { code: 'NOT_AUTHORIZED' });
  const noAuthority = f.open({ authorize: undefined });
  assert.throws(() => noAuthority.recordAuthorAcceptance(task.id, input, context(f.actor, task)), { code: 'NOT_AUTHORIZED' });
  const ownerStore = f.open({ authorize: ({ action }) => action === 'author_acceptance' });
  task = freshTask(ownerStore, ownerStore.recordAuthorAcceptance(task.id, input, context(person('Requirement owner'), task)));
  assert.equal(task.state, 'completed');
  assert.deepEqual(ownerStore.events({ taskId: task.id }).items.slice(-2).map(event => event.action), ['technical_acceptance', 'author_acceptance']);
});

test('a profile cannot silently bind a SQLite store belonging to another project', t => {
  const f = fixture(t);
  assert.throws(() => openStore({ ...f.settings, projectId: 'other-project' }), { code: 'PROJECT_MISMATCH' });
  assert.equal(f.store.getTask(f.task.id).projectId, f.settings.projectId);
});

test('accepted tasks cannot be reopened by transfer, wait or resume with a fresh revision', t => {
  const f = fixture(t, { authorize: technicalAuthority, verifyEvidence: () => true, verifyInspection: () => true });
  for (const requiresAuthorAcceptance of [false, true]) {
    let task = freshTask(f.store, f.store.createTask({ title: 'Terminal fixture', acceptance: { criterion: 'Fixture check.', requiresAuthorAcceptance } }, context(f.actor)));
    task = freshTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
    task = freshTask(f.store, f.store.waitTask(task.id, { run: { runId: task.id }, nextAction: 'Inspect.', release: false }, context(f.actor, task)));
    task = freshTask(f.store, f.store.resumeTask(task.id, { inspection: { runId: task.id, state: 'completed' } }, context(f.actor, task)));
    task = freshTask(f.store, f.store.finishTask(task.id, { verification: { ref: 'fixture-proof:terminal' } }, context(f.actor, task)));
    assert.throws(() => f.store.transferTask(task.id, { to: person('Another worker'), reason: 'Too late.' }, context(f.actor, task)), { code: 'TASK_FINALIZED' });
    assert.throws(() => f.store.waitTask(task.id, { run: { runId: task.id }, nextAction: 'Wait again.', release: true }, context(f.actor, task)), { code: 'TASK_FINALIZED' });
    assert.throws(() => f.store.resumeTask(task.id, { inspection: { runId: task.id, state: 'running' } }, context(f.actor, task)), { code: 'TASK_FINALIZED' });
    assert.deepEqual(f.store.getTask(task.id), task);
  }
});

test('expired assignments are offered only when explicitly requested and profile-authorized', t => {
  let clock = 2000000000000;
  const f = fixture(t, { now: () => clock, leaseMs: 10000 });
  const task = freshTask(f.store, f.store.claimTask(f.task.id, {}, context(f.actor, f.task)));
  clock += 10001;
  const successor = person('Eligible successor');
  assert.equal(f.store.nextTask(), null);
  assert.equal(f.store.nextTask({ includeExpired: true, actor: successor }), null);
  let takeoverAuthorizations = 0;
  const authorized = f.open({ authorize: ({ action }) => {
    if (action === 'takeover') { takeoverAuthorizations++; return true; }
    return undefined;
  } });
  const candidate = authorized.nextTask({ includeExpired: true, actor: successor });
  assert.equal(candidate.id, task.id);
  assert.match(candidate.selectionReason, /; takeover_required$/);
  assert.deepEqual(candidate.assignment, task.assignment);
  assert.equal(authorized.getTask(task.id).revision, task.revision);
  const priorAuthorizations = takeoverAuthorizations;
  const refusedClaim = context(successor, candidate);
  assert.throws(() => authorized.claimTask(candidate.id, {}, refusedClaim), { code: 'ASSIGNMENT_EXPIRED' });
  assert.equal(takeoverAuthorizations, priorAuthorizations, 'Ordinary claim must not consult takeover authority.');
  assert.deepEqual(authorized.getTask(task.id), task);
  assert.equal(authorized.getRequest(refusedClaim.requestId), null);
  const claimed = freshTask(authorized, authorized.takeoverTask(candidate.id, {
    reason: 'Accept the explicitly offered expired assignment.', nextAction: 'Inspect its recorded checkpoint.',
  }, context(successor, candidate)));
  assert.notEqual(claimed.assignment.id, task.assignment.id);
  assert.equal(claimed.assignmentGeneration, 2);
});

test('author rejection preserves the completed run and permits a corrected attempt on the same task', t => {
  const f = fixture(t, {
    authorize: ({ action }) => ['finish', 'author_acceptance'].includes(action) ? true : undefined,
    verifyEvidence: () => true, verifyInspection: () => true,
  });
  let task = freshTask(f.store, f.store.createTask({ title: 'Reviewable fixture', acceptance: { criterion: 'Owner decides.', requiresAuthorAcceptance: true } }, context(f.actor)));
  task = freshTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  task = freshTask(f.store, f.store.waitTask(task.id, { run: { runId: 'original-run' }, nextAction: 'Inspect.', release: false }, context(f.actor, task)));
  task = freshTask(f.store, f.store.resumeTask(task.id, { inspection: { runId: 'original-run', state: 'completed' } }, context(f.actor, task)));
  task = freshTask(f.store, f.store.finishTask(task.id, { verification: { ref: 'fixture-proof:original' } }, context(f.actor, task)));
  task = freshTask(f.store, f.store.recordAuthorAcceptance(task.id, { decision: 'rejected', evidence: 'fixture-order:correct-it' }, context(f.actor, task)));
  assert.equal(task.run, null);
  assert.equal(task.runHistory[0].runId, 'original-run');
  assert.equal(task.runHistory[0].verification.verification.ref, 'fixture-proof:original');
  task = freshTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  task = freshTask(f.store, f.store.waitTask(task.id, { run: { runId: 'corrected-run' }, nextAction: 'Inspect the correction.', release: false }, context(f.actor, task)));
  assert.equal(task.run.runId, 'corrected-run');
  assert.equal(task.runHistory[0].runId, 'original-run');
});

test('creation rejects non-boolean author acceptance without publishing state', t => {
  const f = fixture(t);
  const input = {
    id: `vt-author-type-${randomUUID()}`,
    title: 'Strict author-acceptance input fixture',
    acceptance: { criterion: { type: 'manual', description: 'Review this fixture result.' } },
  };
  const ctx = context(f.actor);
  const eventsBefore = f.store.events({});
  for (const value of ['true', 'false', 1, 0, null, [], {}]) {
    assert.throws(() => f.store.createTask({
      ...input, acceptance: { ...input.acceptance, requiresAuthorAcceptance: value },
    }, ctx), { code: 'INVALID_INPUT' }, `invalid flag ${JSON.stringify(value)}`);
    assert.throws(() => f.store.getTask(input.id), { code: 'TASK_NOT_FOUND' });
    assert.equal(f.store.getRequest(ctx.requestId), null);
    assert.deepEqual(f.store.events({}), eventsBefore);
  }
  const corrected = f.store.createTask({
    ...input, acceptance: { ...input.acceptance, requiresAuthorAcceptance: true },
  }, ctx);
  assert.equal(corrected.target.id, input.id);
  assert.equal(Object.hasOwn(corrected, 'task'), false);
  assert.equal(f.store.getTask(input.id).acceptance.requiresAuthorAcceptance, true);
  assert.equal(corrected.eventSeq, eventsBefore.nextSeq + 1);
  assert.deepEqual(f.store.getRequest(ctx.requestId).result, corrected);
});

test('author acceptance booleans and omission preserve data and live-receipt replay', t => {
  const f = fixture(t);
  const replayOnly = f.open({
    authorize: () => { throw new Error('Replay must not call current authorization.'); },
    // Receipt lifetime is checked against the trusted clock; domain authorization stays untouched.
  });
  for (const flag of [{}, { requiresAuthorAcceptance: false }, { requiresAuthorAcceptance: true }]) {
    const acceptance = {
      criterion: { type: 'manual', description: 'Review this fixture result.' },
      fixtureMetadata: { retained: true }, ...flag,
    };
    const input = { id: `vt-author-valid-${randomUUID()}`, title: 'Valid acceptance fixture', acceptance };
    const ctx = context(f.actor);
    const created = f.store.createTask(input, ctx);
    const createdTask = f.store.getTask(input.id);
    assert.equal(Object.hasOwn(created, 'task'), false);
    assert.equal(created.revision, createdTask.revision);
    assert.deepEqual(createdTask.acceptance, {
      ...acceptance, requiresAuthorAcceptance: flag.requiresAuthorAcceptance === true,
    });
    assert.deepEqual(f.store.getTask(input.id).acceptance, createdTask.acceptance);
    const receipt = f.store.getRequest(ctx.requestId);
    const eventsBefore = f.store.events({});
    assert.deepEqual(replayOnly.createTask(input, ctx), created);
    assert.deepEqual(f.store.getTask(input.id), createdTask);
    assert.deepEqual(f.store.getRequest(ctx.requestId), receipt);
    assert.deepEqual(f.store.events({}), eventsBefore);
  }
});
