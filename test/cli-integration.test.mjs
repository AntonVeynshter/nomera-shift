import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

import { canonicalJSON, openStore } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

// Every integration run exercises the actual core shipped in this source tree.
const storeModule = fileURLToPath(new URL('../src/store.mjs', import.meta.url));
const coreTest = test;

function assertOriginalReceipt(reply, original) {
  for (const [key, value] of Object.entries(original)) assert.deepEqual(reply[key], value, 'Original receipt field: ' + key);
  assert.equal(Object.hasOwn(reply, 'task'), false, 'Historical replies do not substitute a current task snapshot.');
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-flow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = initializeProject(root, { id: 'flow-project', ...beadsOptions() });
  openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: true }).close();
  const actor = { id: randomUUID(), name: 'First worker' };
  const second = { id: randomUUID(), name: 'Next worker' };
  const content = 'Deterministic artifact\n';
  const sha256 = createHash('sha256').update(content).digest('hex');
  fs.writeFileSync(path.join(root, 'artifact.txt'), content);
  const call = async (args, who = actor, extra = {}) => {
    // Keep disposable fixtures isolated even below another project; preserve explicit selections.
    const selected = args.includes('--project') ? args : [...args, '--project', root];
    const result = await runCLI(selected, { cwd: root, env: { NOMERA_SHIFT_SESSION_ID: who.id, NOMERA_SHIFT_AGENT: who.name }, openStore, ...extra });
    assert.ok(Buffer.byteLength(result.output) <= 2048, 'CLI output must stay within 2048 UTF-8 bytes');
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  const create = () => call(['task', 'create', '--title', 'Check the artifact', '--acceptance', 'The agreed checksum matches', '--artifact', 'artifact.txt', '--sha256', sha256]);
  const readTask = async (id, who = actor) => {
    const shown = await call(['task', 'show', id], who);
    assert.equal(shown.ok, true, JSON.stringify(shown));
    return shown.task;
  };
  const readReceipt = requestId => {
    const store = openStore({ dbPath: profile.dbPath, projectId: profile.projectId, ...beadsOptions() });
    try {
      const receipt = store.getRequest(requestId);
      assert.ok(receipt, 'The real Store retained this request.');
      return receipt.result;
    } finally { store.close(); }
  };
  return { root, profile, actor, second, call, create, sha256, readTask, readReceipt };
}

test('standalone help, parse failures and missing core are bounded', async () => {
  for (const args of [['--help'], ['task', 'unknown'], ['task', 'create', '--title'], ['--version']]) {
    const result = await runCLI(args, { env: {} });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    assert.doesNotThrow(() => JSON.parse(result.output));
  }
});

coreTest('real core: task questions stay visible after reading and successful SHA proof permits finish', async (t) => {
  const f = fixture(t);
  const created = await f.create();
  assert.equal(created.ok, true);
  const id = created.target.id;
  const claimed = await f.call(['task', 'claim', id]);
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal((await f.readTask(id)).assignment.holderId, f.actor.id);
  const question = await f.call(['task', 'comment', id, '--text', 'Was the agreed artifact used?', '--question']);
  const questionId = (await f.readTask(id)).unresolvedQuestions.items[0].id;
  assert.equal(question.result.commentId, questionId);
  await f.call(['task', 'question-read', id, questionId]);
  const shown = await f.call(['task', 'show', id]);
  assert.equal(shown.task.unresolvedQuestions.count, 1);
  assert.equal(shown.task.unresolvedQuestions.items[0].read, true);
  const refused = await f.call(['task', 'finish', id, '--evidence', 'passed:true']);
  assert.equal(refused.error.code, 'OPEN_QUESTIONS');
  await f.call(['task', 'question-resolve', id, questionId, '--text', 'The criterion names the agreed artifact.']);
  const verified = await f.call(['task', 'verify', id]);
  assert.equal(verified.sha256, f.sha256);
  const finished = await f.call(['task', 'finish', id, '--evidence', verified.verificationRef]);
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(finished.result.state, 'completed');
  const finishedTask = await f.readTask(id);
  assert.equal(finishedTask.revision, finished.revision);
  assert.equal(finishedTask.state, 'completed');
  assert.ok(finishedTask.technicalAcceptance);
  assert.equal(finishedTask.authorAcceptance, null);
});

coreTest('real core: lost claim reply replays its old CAS; changed intent conflicts', async (t) => {
  const f = fixture(t);
  const id = (await f.create()).target.id;
  const request = randomUUID();
  const first = await f.call(['task', 'claim', id, '--request-id', request]);
  assert.equal(first.ok, true, JSON.stringify(first));
  const original = f.readReceipt(request);
  assertOriginalReceipt(first, original);
  await f.call(['task', 'comment', id, '--text', 'A later revision after the lost claim reply.']);
  assert.ok((await f.readTask(id)).revision > first.revision);
  const replay = await f.call(['task', 'claim', id, '--request-id', request]);
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.equal(replay.result.assignmentId, first.result.assignmentId);
  assertOriginalReceipt(replay, original);
  const changed = await f.call(['task', 'comment', id, '--text', 'Different operation', '--request-id', request]);
  assert.equal(changed.error.code, 'REQUEST_ID_CONFLICT');
  const otherActor = await f.call(['task', 'claim', id, '--request-id', request], f.second);
  assert.equal(otherActor.error.code, 'REQUEST_ID_CONFLICT');
  const receipt = await f.call(['request', 'show', request]);
  assert.equal(receipt.kind, 'committed-request');
  assert.equal(receipt.result.assignmentId, first.result.assignmentId);
  assertOriginalReceipt(receipt, original);
});

coreTest('real core: claim replay committed after CLI preflight reports replay metadata', async (t) => {
  const f = fixture(t);
  const created = await f.call(['task', 'create', '--project', f.root,
    '--title', 'Replay after CLI preflight', '--acceptance', 'Return the exact committed claim as replay.']);
  assert.equal(created.ok, true, JSON.stringify(created));
  const id = created.target.id;
  const requestId = randomUUID();
  const preflight = [];
  let committed, storeReplay;
  const interceptedOpenStore = options => {
    const real = openStore(options);
    return {
      ...real,
      getRequestEvidence(receivedId, ...args) {
        const evidence = real.getRequestEvidence(receivedId, ...args);
        if (receivedId === requestId) preflight.push(evidence);
        return evidence;
      },
      claimTask(taskId, input, context, options) {
        assert.deepEqual(options, { includeOutcome: true });
        assert.equal(context.requestId, requestId);
        assert.equal(taskId, id);
        assert.equal(preflight.length, 1);
        assert.equal(preflight[0].receipt, null, 'The real receipt was absent at CLI preflight.');
        assert.equal(preflight[0].committed, null, 'The journal did not identify an old commit at preflight.');
        // Deterministically place the competing identical commit after preflight.
        committed = real.claimTask(taskId, input, context);
        storeReplay = real.claimTask(taskId, input, context, options);
        return storeReplay;
      },
    };
  };
  const replay = await f.call(['task', 'claim', id, '--project', f.root,
    '--revision', String(created.revision), '--request-id', requestId],
    f.actor, { openStore: interceptedOpenStore });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(preflight.length, 1);
  assert.equal(preflight[0].receipt, null);
  assert.equal(preflight[0].committed, null);
  assert.equal(storeReplay.replayed, true, 'Core identifies the actual replay after preflight.');
  assert.deepEqual(storeReplay.result, committed, 'Core returns the exact previously committed result.');
  assertOriginalReceipt(replay, committed);
  assert.equal(replay.eventSeq, committed.eventSeq);
  assert.equal(replay.revision, committed.revision);
  assert.equal(replay.result.assignmentId, committed.result.assignmentId);
  const check = openStore({ dbPath: f.profile.dbPath, projectId: f.profile.projectId,
    ...beadsOptions(), initialize: false });
  try {
    const current = check.getTask(id);
    const claims = check.events({ taskId: id, limit: 100 }).items.filter(event => event.action === 'claim');
    assert.equal(current.revision, created.revision + 1, 'Only one claim revision committed.');
    assert.equal(current.revision, committed.revision);
    assert.equal(current.assignment.id, committed.result.assignmentId);
    assert.equal(current.assignmentGeneration, committed.result.assignmentGeneration);
    assert.equal(current.assignment.generation, committed.result.assignmentGeneration);
    assert.equal(claims.length, 1, 'The same request must not create another claim event.');
    assert.equal(claims[0].seq, committed.eventSeq);
    assert.deepEqual(check.getRequest(requestId).result, committed);
    t.diagnostic(JSON.stringify({ preflightReceipt: null, requestId, eventSeq: committed.eventSeq,
      assignmentId: committed.result.assignmentId, currentRevision: current.revision,
      claimEvents: claims.length, coreReplayedOriginalResult: true,
      cliReplayed: replay.replayed, inlineReplayPresent: Object.hasOwn(replay, 'replayed') }));
  } finally { check.close(); }
  assert.equal(replay.replayed, true, 'Bounded output must preserve the true replay marker.');
});

coreTest('real core: mutation outcome opt-in preserves legacy results and durable receipts', t => {
  const f = fixture(t);
  const store = openStore({ dbPath: f.profile.dbPath, projectId: f.profile.projectId, ...beadsOptions() });
  try {
    const input = { title: 'Opt-in outcome', acceptance: { criterion: 'Keep durable result bytes stable.' } };
    const context = { requestId: randomUUID(), actor: { sessionUuid: f.actor.id, name: f.actor.name } };
    const fresh = store.createTask(input, context, { includeOutcome: true });
    assert.deepEqual(Object.keys(fresh).sort(), ['replayed', 'result']);
    assert.equal(fresh.replayed, false);
    const receipt = store.getRequest(context.requestId);
    assert.deepEqual(receipt.result, fresh.result);
    assert.deepEqual(Object.keys(receipt.result).sort(), [
      'actorId', 'at', 'digest', 'eventSeq', 'expiresAt', 'operation',
      'projectId', 'requestId', 'result', 'revision', 'target',
    ].sort());
    const originalRequest = { projectId: f.profile.projectId, operation: 'create', targetId: null,
      actor: { ...context.actor, role: null }, expectedRevision: null, assignmentId: null, input };
    assert.equal(receipt.result.digest, createHash('sha256').update(canonicalJSON(originalRequest)).digest('hex'),
      'The original input, actor and omitted optional fences remain bound; outcome options are not request input.');
    assert.equal(Object.hasOwn(receipt, 'request'), false, 'The receipt retains the digest, not a request body.');
    assert.equal(Object.hasOwn(receipt.result, 'task'), false, 'The receipt retains no full task snapshot.');
    assert.deepEqual(store.createTask(input, context), fresh.result, 'Default callers retain the original short result.');
    const replay = store.createTask(input, context, { includeOutcome: true });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, fresh.result);
    assert.equal(store.events({ taskId: fresh.result.target.id, limit: 100 }).items.length, 1);
    assert.deepEqual(store.getRequest(context.requestId), receipt, 'Opt-in does not rewrite a receipt.');
  } finally { store.close(); }
});

coreTest('real core: role assignment and review outcome decorations survive fresh calls and replay', async t => {
  const f = fixture(t);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.roles = [{ id: 'outcome-review', title: 'Outcome review', criticality: 'high', scope: 'project', capacity: 1 }];
  profile.acceptance.manualReviewerSessionIds = [f.actor.id];
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  const created = await f.call(['task', 'create', '--title', 'Decorated mutation', '--acceptance',
    'The fixture review is recorded with its original receipt.', '--role', 'outcome-review']);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.replayed, false);
  const joinRequest = randomUUID();
  const joined = await f.call(['role', 'join', '--request-id', joinRequest]);
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal(joined.kind, 'role-assignment');
  assert.equal(joined.selection.roleId, 'outcome-review');
  assert.equal(joined.replayed, false);
  const originalJoin = f.readReceipt(joinRequest);
  const joinedAgain = await f.call(['role', 'join', '--request-id', joinRequest]);
  assert.equal(joinedAgain.ok, true, JSON.stringify(joinedAgain));
  assert.equal(joinedAgain.kind, 'role-assignment');
  assert.equal(joinedAgain.replayed, true);
  assert.equal(joinedAgain.eventSeq, joined.eventSeq);
  assert.equal(joinedAgain.result.assignmentId, joined.result.assignmentId);
  assertOriginalReceipt(joinedAgain, originalJoin);
  const reviewRequest = randomUUID();
  const reviewArgs = ['task', 'review', created.target.id, '--decision', 'accepted', '--artifact', 'artifact.txt',
    '--reason', 'The disposable fixture artifact supports this test criterion.', '--request-id', reviewRequest];
  const reviewed = await f.call(reviewArgs);
  assert.equal(reviewed.ok, true, JSON.stringify(reviewed));
  assert.equal(reviewed.reviewRef, 'review:' + reviewRequest);
  assert.equal(reviewed.reviewDecision, 'accepted');
  assert.equal(reviewed.replayed, false);
  const originalReview = f.readReceipt(reviewRequest);
  const transferred = await f.call(['task', 'transfer', created.target.id, '--to-agent-id', f.second.id,
    '--to-agent', f.second.name, '--reason', 'Advance ownership after the retained review.']);
  assert.equal(transferred.ok, true, JSON.stringify(transferred));
  assert.ok(transferred.result.assignmentGeneration > joined.result.assignmentGeneration);
  fs.unlinkSync(path.join(f.root, 'artifact.txt'));
  const replay = await f.call(reviewArgs);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.reviewRef, reviewed.reviewRef);
  assert.equal(replay.reviewDecision, reviewed.reviewDecision);
  assert.equal(replay.eventSeq, reviewed.eventSeq);
  assertOriginalReceipt(replay, originalReview);
  const check = openStore({ dbPath: f.profile.dbPath, projectId: f.profile.projectId, ...beadsOptions(), initialize: false });
  try {
    const receipt = check.getRequest(reviewRequest);
    assert.equal(Object.hasOwn(receipt.result, 'reviewRef'), false, 'CLI decoration stays outside the durable result.');
    assert.equal(Object.hasOwn(receipt.result, 'replayed'), false);
    const current = check.getTask(created.target.id);
    assert.equal(current.revision, transferred.revision, 'Review replay creates no new revision after transfer.');
    assert.equal(current.assignment.id, transferred.result.assignmentId);
    assert.equal(current.assignmentGeneration, transferred.result.assignmentGeneration);
    assert.equal(check.events({ taskId: created.target.id, limit: 100 }).items.filter(event =>
      event.action === 'technical_review').length, 1, 'The original review event remains unique.');
  } finally { check.close(); }
});

coreTest('real core: transferred task rejects former holder and stale revisions', async (t) => {
  const f = fixture(t);
  const id = (await f.create()).target.id;
  const held = await f.call(['task', 'claim', id]);
  const proof = await f.call(['task', 'verify', id]);
  const transfer = await f.call(['task', 'transfer', id, '--to-agent-id', f.second.id, '--to-agent', f.second.name, '--reason', 'Next session continues.']);
  assert.equal(transfer.ok, true, JSON.stringify(transfer));
  assert.equal(transfer.result.assignmentGeneration, 2);
  const old = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef]);
  assert.ok(['STALE_ASSIGNMENT', 'NOT_AUTHORIZED'].includes(old.error.code));
  const unchanged = await f.call(['task', 'show', id]);
  assert.equal(unchanged.task.assignment.holderId, f.second.id);
  assert.equal(unchanged.task.state, 'in_progress');
  const stale = await f.call(['task', 'comment', id, '--text', 'Stale writer', '--revision', String(held.revision)]);
  assert.equal(stale.error.code, 'REVISION_CONFLICT');
});

coreTest('real core: missing runner leaves the task unchanged', async (t) => {
  const f = fixture(t);
  const id = (await f.create()).target.id;
  const held = await f.call(['task', 'claim', id]);
  const result = await f.call(['task', 'wait', id, '--run', 'run-existing', '--next', 'Observe the existing operation.']);
  assert.equal(result.error.code, 'RUNNER_NOT_CONFIGURED');
  const after = await f.call(['task', 'show', id]);
  assert.equal(after.task.revision, held.revision);
  assert.equal(after.task.assignment.id, held.result.assignmentId);
  assert.equal(after.task.run, null);
});

coreTest('real core: synthetic runner resume replay keeps original observation, fresh request observes completion', async (t) => {
  const f = fixture(t);
  const id = (await f.create()).target.id;
  await f.call(['task', 'claim', id]);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.policy.allowWaitRelease = true;
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  const receipt = { schemaVersion: 1, projectId: profile.projectId, taskId: id, runId: 'run-synthetic', attemptId: 'attempt-synthetic',
    resourceId: 'resource-synthetic', state: 'running', runnerState: 'running', createdAt: new Date().toISOString(), observedAt: new Date().toISOString(),
    instance: { runnerKind: 'test-double', runnerId: 'synthetic-only', processId: null, startFingerprint: 'fixture' },
    receiptRef: 'receipt:fixture', outcome: { exitCode: null, signal: null, resultRef: 'artifact.txt' } };
  let calls = 0;
  const inspect = async () => { calls += 1; return structuredClone(receipt); };
  const wait = await f.call(['task', 'wait', id, '--run', receipt.runId, '--next', 'Check the existing operation.', '--release'], f.actor, { inspect });
  assert.equal(wait.ok, true, JSON.stringify(wait));
  assert.equal((await f.readTask(id)).assignment, null);
  await f.call(['task', 'claim', id], f.second);
  const request = randomUUID();
  const first = await f.call(['task', 'resume', id, '--request-id', request], f.second, { inspect });
  assert.equal(first.ok, true, JSON.stringify(first));
  const firstTask = await f.readTask(id, f.second);
  assert.equal(firstTask.run.state, 'running');
  const original = f.readReceipt(request);
  const beforeReplayCalls = calls;
  receipt.state = 'completed'; receipt.runnerState = 'succeeded'; receipt.outcome.exitCode = 0;
  const replay = await f.call(['task', 'resume', id, '--request-id', request], f.second, { inspect });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assertOriginalReceipt(replay, original);
  assert.equal(calls, beforeReplayCalls);
  assert.deepEqual(await f.readTask(id, f.second), firstTask,
    'Replay must neither re-observe the runner nor replace the original running state.');
  const fresh = await f.call(['task', 'resume', id], f.second, { inspect });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  const freshTask = await f.readTask(id, f.second);
  assert.equal(freshTask.run.state, 'completed');
  assert.equal(freshTask.run.id, receipt.runId);
  assert.equal(fresh.result.runId, receipt.runId);
  const verified = await f.call(['task', 'verify', id], f.second);
  const finished = await f.call(['task', 'finish', id, '--evidence', verified.verificationRef], f.second);
  assert.equal(finished.result.state, 'completed');
  assert.equal((await f.readTask(id, f.second)).state, 'completed');
});

coreTest('real core: technical permission and requirement-owner acceptance are separate gates', async (t) => {
  const f = fixture(t);
  const created = await f.call(['task', 'create', '--title', 'Artifact plus owner review', '--acceptance', 'Checksum plus owner decision',
    '--artifact', 'artifact.txt', '--sha256', f.sha256, '--requires-author-acceptance']);
  const id = created.target.id;
  await f.call(['task', 'claim', id]);
  const proof = await f.call(['task', 'verify', id]);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  delete profile.acceptance.technicalAcceptance;
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  const unauthorizedTechnical = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef]);
  assert.equal(unauthorizedTechnical.error.code, 'NOT_AUTHORIZED');
  profile.acceptance.technicalAcceptance = 'current-holder';
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  const technical = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef]);
  assert.equal(technical.result.state, 'awaiting_author');
  const technicalTask = await f.readTask(id);
  assert.equal(technicalTask.state, 'awaiting_author');
  assert.equal(technicalTask.authorAcceptance, null);
  const denied = await f.call(['task', 'author-accept', id, '--decision', 'accepted', '--evidence', 'review:agreed'], f.second);
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  profile.acceptance.authorSessionIds = [f.second.id];
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  const accepted = await f.call(['task', 'author-accept', id, '--decision', 'accepted', '--evidence', 'review:agreed'], f.second);
  assert.equal(accepted.result.state, 'completed');
  const acceptedTask = await f.readTask(id, f.second);
  assert.equal(acceptedTask.state, 'completed');
  assert.equal(acceptedTask.authorAcceptance.decision, 'accepted');
});

coreTest('temporary integration fixture: launcher stdout plus stderr stays bounded', (t) => {
  const f = fixture(t);
  const app = path.join(f.root, 'temporary-cli-fixture');
  fs.mkdirSync(app);
  fs.cpSync(new URL('../src', import.meta.url), path.join(app, 'src'), { recursive: true });
  fs.cpSync(new URL('../bin', import.meta.url), path.join(app, 'bin'), { recursive: true });
  fs.copyFileSync(path.resolve(storeModule), path.join(app, 'src', 'store.mjs'));
  const title = 'Café ◆◆◆◆ 🌍 '.repeat(400);
  const result = spawnSync(process.execPath, [path.join(app, 'bin', 'nomera-shift.mjs'), 'task', 'create', '--project', f.root,
    '--agent-id', f.actor.id, '--agent', f.actor.name, '--title', title, '--acceptance', 'A textual criterion'],
  { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= 2048);
  assert.equal(result.stderr, '');
  const body = JSON.parse(result.stdout);
  assert.equal(body.ok, true);
  assert.match(body.target.id, /^vt-/);
  assert.equal(body.committed, true);
  assert.equal(Object.hasOwn(body, 'task'), false, 'A short receipt does not return the large task snapshot.');
  const store = openStore({ dbPath: f.profile.dbPath, projectId: f.profile.projectId, ...beadsOptions() });
  try { assert.equal(store.getTask(body.target.id).title, title, 'Bounded output and native projection must preserve the complete task title.'); }
  finally { store.close(); }
});

coreTest('failure to write detail after commit reports recoverable committed request', async (t) => {
  const f = fixture(t);
  fs.symlinkSync(f.root, path.join(f.root, '.nomera-shift', 'details'), process.platform === 'win32' ? 'junction' : 'dir');
  const requestId = randomUUID();
  const committed = await f.call(['task', 'create', '--title', 'Committed result', '--acceptance', 'Criterion', '--request-id', requestId]);
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.equal(committed.committed, true);
  assert.equal(Object.hasOwn(committed, 'detail'), false,
    'The short create receipt fits inline and needs no detail publication.');
  const original = f.readReceipt(requestId);
  // request show is the actual remaining publisher of the complete historical receipt.
  const result = await f.call(['request', 'show', requestId]);
  assert.equal(result.ok, false);
  assert.equal(result.committed, true);
  assert.equal(result.requestId, requestId);
  assert.equal(result.error.code, 'SYMLINK_PATH_REFUSED');
  assert.equal(result.revision, original.revision);
  assert.deepEqual(result.target, original.target);
  fs.unlinkSync(path.join(f.root, '.nomera-shift', 'details'));
  const recovered = await f.call(['request', 'show', requestId]);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.revision, 1);
  assertOriginalReceipt(recovered, original);
  const check = openStore({ dbPath: f.profile.dbPath, projectId: f.profile.projectId, ...beadsOptions() });
  try { assert.equal(check.events({ taskId: original.target.id, limit: 100 }).items.length, 1); }
  finally { check.close(); }
});

coreTest('real boundary and core: first started instance stays pinned across unknown observations', async (t) => {
  const f = fixture(t);
  const id = (await f.create()).target.id;
  const claimed = await f.call(['task', 'claim', id]);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.runner = { module: './synthetic-driver.mjs' };
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  fs.writeFileSync(path.join(f.root, 'synthetic-driver.mjs'),
    'import fs from "node:fs"; import path from "node:path";\n' +
    'export function inspectRun({projectRoot}) { return JSON.parse(fs.readFileSync(path.join(projectRoot,"synthetic-receipt.json"),"utf8")); }\n');
  const receipt = { schemaVersion: 1, projectId: profile.projectId, taskId: id, runId: 'run-pinned', attemptId: 'attempt-pinned',
    resourceId: 'resource-pinned', state: 'reserved', createdAt: new Date().toISOString(), observedAt: new Date().toISOString(),
    taskRevision: claimed.revision, assignmentId: claimed.result.assignmentId, initiatingSessionId: f.actor.id,
    commandRef: 'commands/pinned.json', commandDigest: 'a'.repeat(64), shiftVersion: 'fixture',
    instance: { runnerKind: 'test-double', runnerId: 'fixture-only', processId: null, startFingerprint: null },
    receiptRef: 'receipt:pinned', outcome: { exitCode: null, signal: null, resultRef: 'artifact.txt' } };
  const save = () => fs.writeFileSync(path.join(f.root, 'synthetic-receipt.json'), JSON.stringify(receipt));
  save();
  const waited = await f.call(['task', 'wait', id, '--run', receipt.runId, '--next', 'Observe the same run.']);
  assert.equal(waited.ok, true);
  receipt.state = 'running'; receipt.startedAt = new Date().toISOString();
  receipt.instance.processId = 101; receipt.instance.startFingerprint = 'FIRST'; save();
  const running = await f.call(['task', 'resume', id]);
  assert.equal(running.ok, true, JSON.stringify(running));
  assert.equal((await f.readTask(id)).run.state, 'running');
  receipt.state = 'unknown'; receipt.instance.processId = null; receipt.instance.startFingerprint = null; save();
  const unknown = await f.call(['task', 'resume', id]);
  assert.equal(unknown.result.state, 'blocked');
  receipt.state = 'succeeded'; receipt.finishedAt = new Date().toISOString(); receipt.outcome.exitCode = 0;
  receipt.instance.processId = 202; receipt.instance.startFingerprint = 'SECOND'; save();
  const changed = await f.call(['task', 'resume', id]);
  assert.equal(changed.ok, false);
  assert.equal(changed.error.code, 'RUN_IDENTITY_MISMATCH');
  const unchanged = await f.call(['task', 'show', id]);
  assert.equal(unchanged.task.revision, unknown.revision);
  receipt.instance.processId = 101; receipt.instance.startFingerprint = 'FIRST'; save();
  const recovered = await f.call(['task', 'resume', id]);
  assert.equal(recovered.ok, true);
  assert.equal((await f.readTask(id)).run.state, 'completed');
});

coreTest('last confirmed result is visible at wait/show/next, replay preserves it and unknown does not erase it', async (t) => {
  const f = fixture(t);
  const id = (await f.create()).target.id;
  await f.call(['task', 'claim', id]);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.policy.allowWaitRelease = true;
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  const observed = { schemaVersion: 1, projectId: profile.projectId, taskId: id, runId: 'run-confirmed', attemptId: 'attempt-confirmed',
    resourceId: 'resource-confirmed', state: 'running', runnerState: 'running', createdAt: '2026-01-02T03:00:00.000Z',
    startedAt: '2026-01-02T03:04:05.000Z', observedAt: '2026-01-02T03:05:06.000Z',
    instance: { runnerKind: 'test-double', runnerId: 'fixture-only', processId: null, startFingerprint: 'fixed-instance' },
    receiptRef: 'receipt:confirmed', outcome: { exitCode: null, signal: null, resultRef: 'artifact.txt' } };
  let inspections = 0;
  const inspect = async () => { inspections += 1; return structuredClone(observed); };
  const requestId = randomUUID();
  const args = ['task', 'wait', id, '--run', observed.runId, '--next', 'Observe the same operation.', '--release', '--request-id', requestId];
  const waited = await f.call(args, f.actor, { inspect });
  assert.equal(waited.ok, true);
  const waitedTask = await f.readTask(id);
  assert.equal(waitedTask.run.state, 'running');
  assert.equal(waitedTask.lastConfirmed.action, 'operation_running');
  assert.equal(waitedTask.lastConfirmed.factualAt, observed.startedAt);
  assert.equal(waitedTask.lastConfirmed.observedAt, observed.observedAt);
  assert.equal(waitedTask.lastConfirmed.evidence, observed.receiptRef);
  assert.equal(waitedTask.technicalAcceptance, null);
  assert.ok(Number.isFinite(Date.parse(waitedTask.lastConfirmed.recordedAt)));
  const originalWait = f.readReceipt(requestId);
  const shown = await f.call(['task', 'show', id], f.second);
  assert.deepEqual(shown.task.lastConfirmed, waitedTask.lastConfirmed);
  const next = await f.call(['task', 'next'], f.second);
  assert.equal(next.task.id, id);
  assert.deepEqual(next.task.lastConfirmed, waitedTask.lastConfirmed);
  assert.equal(typeof next.task.selectionReason, 'string');
  assert.ok(next.task.selectionReason.length > 0);
  assert.equal(Object.hasOwn(shown.task, 'selectionReason'), false, 'Selection reason is not persisted as task state.');
  observed.state = 'completed'; observed.runnerState = 'succeeded'; observed.finishedAt = '2026-01-02T03:07:08.000Z'; observed.outcome.exitCode = 0;
  const beforeReplay = inspections;
  const replay = await f.call(args, f.actor, { inspect });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(inspections, beforeReplay);
  assertOriginalReceipt(replay, originalWait);
  assert.deepEqual((await f.readTask(id)).lastConfirmed, waitedTask.lastConfirmed,
    'Replay leaves the original confirmed observation unchanged.');
  await f.call(['task', 'claim', id], f.second);
  const completed = await f.call(['task', 'resume', id], f.second, { inspect });
  assert.equal(completed.ok, true, JSON.stringify(completed));
  const completedTask = await f.readTask(id, f.second);
  assert.equal(completedTask.lastConfirmed.action, 'operation_completed');
  assert.equal(completedTask.lastConfirmed.factualAt, observed.finishedAt);
  assert.equal(completedTask.lastConfirmed.evidence, observed.receiptRef);
  assert.equal(completedTask.technicalAcceptance, null);
  observed.state = 'unknown'; observed.runnerState = 'unknown'; observed.observedAt = '2026-01-02T03:09:10.000Z';
  const unknown = await f.call(['task', 'resume', id], f.second, { inspect });
  assert.equal(unknown.result.state, 'blocked');
  assert.deepEqual((await f.readTask(id, f.second)).lastConfirmed, completedTask.lastConfirmed);
  observed.state = 'completed'; observed.runnerState = 'succeeded';
  await f.call(['task', 'resume', id], f.second, { inspect });
  const proof = await f.call(['task', 'verify', id], f.second);
  const finished = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef], f.second);
  assert.equal(finished.ok, true, JSON.stringify(finished));
  const finishedTask = await f.readTask(id, f.second);
  assert.equal(finishedTask.lastConfirmed.action, 'technical_acceptance');
  assert.equal(finishedTask.lastConfirmed.evidence, proof.verificationRef);
  assert.equal(finishedTask.lastConfirmed.factualAt, finishedTask.technicalAcceptance.at);
  assert.notEqual(finishedTask.lastConfirmed.factualAt, observed.finishedAt);
});

coreTest('resource occupancy excludes another task while its released run is active and next explains the selection', async (t) => {
  const f = fixture(t);
  const create = async (title, role, resource) => f.call(['task', 'create', '--title', title, '--acceptance', 'Criterion', '--role', role, '--resource', resource]);
  const active = (await create('Observe active operation', 'observer', 'resource-exclusive')).target.id;
  const blocked = (await create('Second operation on same resource', 'executor', 'resource-exclusive')).target.id;
  const available = (await create('Operation on available resource', 'executor', 'resource-other')).target.id;
  await f.call(['task', 'claim', active]);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.policy.allowWaitRelease = true;
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  const observed = { runId: 'run-exclusive', resourceId: 'resource-exclusive', attemptId: 'attempt-exclusive', state: 'running',
    startedAt: '2026-01-02T03:04:05.000Z', observedAt: '2026-01-02T03:05:06.000Z', receiptRef: 'receipt:exclusive',
    instance: { runnerKind: 'test-double', runnerId: 'fixture-only', processId: null, startFingerprint: 'exclusive-instance' } };
  const inspect = async () => structuredClone(observed);
  const wait = await f.call(['task', 'wait', active, '--run', observed.runId, '--next', 'Observe the existing run.', '--release'], f.actor, { inspect });
  assert.equal(wait.ok, true);
  assert.equal((await f.readTask(active)).assignment, null);
  const next = await f.call(['task', 'next', '--role', 'executor'], f.second);
  assert.equal(next.task.id, available);
  assert.equal(next.task.resource, 'resource-other');
  assert.match(next.task.selectionReason, /resource=available_for_this_task/);
  const refusal = await f.call(['task', 'claim', blocked], f.second);
  assert.equal(refusal.error.code, 'RESOURCE_BUSY');
  const observer = await f.call(['task', 'claim', active], f.second);
  assert.equal(observer.ok, true, 'A successor can claim the same task to observe its existing operation.');
  observed.state = 'unknown';
  assert.equal((await f.call(['task', 'resume', active], f.second, { inspect })).result.state, 'blocked');
  assert.equal((await f.call(['task', 'next', '--role', 'executor'], f.second)).task.id, available);
});

coreTest('real core: explicitly fenced CLI renewal preserves replay and authoritative refusals', async t => {
  const f = fixture(t);
  let clock = Date.now();
  const call = (args, who = f.actor) => f.call(args, who, {
    openStore: settings => openStore({ ...settings, now: () => clock, leaseMs: 60 * 60 * 1000 }),
  });
  const created = await call(['task', 'create', '--title', 'Explicit renewal fences',
    '--acceptance', 'Preserve the current assignment and exact durable request.']);
  assert.equal(created.ok, true, JSON.stringify(created));
  const held = await call(['task', 'claim', created.target.id]);
  assert.equal(held.ok, true, JSON.stringify(held));
  const id = held.target.id;
  const assignment = held.result.assignmentId;
  const originalRenewalNumber = held.result.renewalNumber;
  const requestId = randomUUID();
  const renewArgs = (revision, assignmentId = assignment, request = randomUUID(),
    renewalNumber = originalRenewalNumber) => [
    'task', 'renew', id, '--revision', String(revision), '--assignment', assignmentId,
    '--generation', String(held.result.assignmentGeneration), '--renewal-number', String(renewalNumber),
    '--request-id', request, '--progress', 'Verified the isolated checkpoint.',
    '--evidence', 'fixture:checkpoint', '--next', 'Inspect the same assignment.',
  ];
  clock += 1000;
  const originalArgs = renewArgs(held.revision, assignment, requestId);
  const renewed = await call(originalArgs);
  assert.equal(renewed.ok, true, JSON.stringify(renewed));
  assert.equal(renewed.revision, held.revision, 'Approved renewal is eventless and leaves the task revision unchanged.');
  assert.equal(renewed.eventSeq, null);
  assert.equal(renewed.result.renewalNumber, originalRenewalNumber + 1);
  assert.equal(renewed.result.assignmentId, assignment);
  const original = f.readReceipt(requestId);

  const later = await call(['task', 'comment', id, '--text', 'A later revision after the retained renewal.']);
  assert.equal(later.ok, true, JSON.stringify(later));
  clock += 1000;
  const replay = await call(originalArgs);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, renewed.revision);
  assert.equal(replay.result.expiresAt, renewed.result.expiresAt);
  assertOriginalReceipt(replay, original);
  const current = await call(['task', 'show', id]);
  assert.equal(current.task.revision, later.revision);
  assert.equal(current.task.assignment.expiresAt, renewed.result.expiresAt);

  const stale = await call(renewArgs(held.revision, assignment, randomUUID(),
    current.task.assignment.renewalNumber));
  assert.equal(stale.error.code, 'REVISION_CONFLICT');
  const wrongAssignment = await call(renewArgs(current.task.revision, randomUUID(), randomUUID(),
    current.task.assignment.renewalNumber));
  assert.equal(wrongAssignment.error.code, 'STALE_ASSIGNMENT');
  const wrongHolder = await call(renewArgs(current.task.revision, assignment, randomUUID(),
    current.task.assignment.renewalNumber), f.second);
  assert.equal(wrongHolder.error.code, 'STALE_ASSIGNMENT');
  clock = Date.parse(current.task.assignment.expiresAt);
  const expired = await call(renewArgs(current.task.revision, assignment, randomUUID(),
    current.task.assignment.renewalNumber));
  assert.equal(expired.error.code, 'ASSIGNMENT_EXPIRED');
  const after = await call(['task', 'show', id]);
  assert.equal(after.task.revision, current.task.revision);
  assert.deepEqual(after.task.assignment, current.task.assignment);
});
