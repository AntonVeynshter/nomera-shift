import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

const NOW = 2000000000000; // Ahead of the real helper's commit deadline clock.

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-finish-fences-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'finish-fences-fixture', ...beadsOptions() });
  const actor = { id: randomUUID(), name: 'Finish fixture holder' };
  const second = { id: randomUUID(), name: 'Other fixture actor' };
  const content = 'Exact agreed finish artifact\n';
  const artifact = path.join(root, 'artifact.txt');
  const sha256 = createHash('sha256').update(content).digest('hex');
  fs.writeFileSync(artifact, content);
  let clock = NOW;
  const factory = options => openStore({ ...options, now: () => clock, leaseMs: 60 * 60 * 1000 });
  factory({ ...profile, initialize: true }).close();
  const call = async (args, who = actor, runtime = {}) => {
    let taskReads = 0, receiptReads = 0, opens = 0, closes = 0, storeContext;
    if (!args.includes('--project')) args = [...args, '--project', root];
    const result = await runCLI(args, { cwd: root, operationContext: runtime.operationContext,
      env: { NOMERA_SHIFT_SESSION_ID: who.id, NOMERA_SHIFT_AGENT: who.name },
      openStore: options => {
        opens++;
        storeContext = options.operationContext;
        const store = factory(options);
        const getTask = store.getTask.bind(store);
        const close = store.close.bind(store);
        const getRequestEvidence = store.getRequestEvidence.bind(store);
        store.getRequestEvidence = (...args) => { receiptReads++; return getRequestEvidence(...args); };
        // Observe the CLI boundary while retaining the real store and verifier.
        store.getTask = (...args) => { taskReads += 1; return getTask(...args); };
        store.close = (...args) => { closes++; return close(...args); };
        return store;
      } });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output), taskReads, receiptReads, opens, closes, storeContext };
  };
  const read = work => {
    const store = factory(profile);
    try { return work(store); } finally { store.close(); }
  };
  const snapshot = id => read(store => ({ task: store.getTask(id), events: store.events({ taskId: id }) }));
  const receipt = id => read(store => store.getRequest(id));
  const ready = async (requiresAuthorAcceptance = false) => {
    const created = await call(['task', 'create', '--title', 'Finish exact artifact',
      '--acceptance', 'The agreed bytes match', '--artifact', 'artifact.txt', '--sha256', sha256,
      ...(requiresAuthorAcceptance ? ['--requires-author-acceptance'] : [])]);
    assert.equal(created.ok, true, JSON.stringify(created));
    const claimed = await call(['task', 'claim', created.taskId, '--revision', String(created.revision)]);
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const id = claimed.taskId;
    assert.equal(id, created.taskId);
    const revision = claimed.revision;
    const assignment = claimed.result.assignmentId;
    const proof = await call(['task', 'verify', id, '--revision', String(revision), '--assignment', assignment]);
    assert.equal(proof.ok, true, JSON.stringify(proof));
    assert.equal(proof.taskReads, 1, 'Verification still needs the actual task even with explicit fences.');
    return { id, revision, assignment, generation: claimed.result.assignmentGeneration,
      expiresAt: claimed.result.expiresAt, proof: proof.verificationRef };
  };
  return { root, profile, actor, second, artifact, content, call, snapshot, receipt, ready,
    setClock: value => { clock = value; } };
}

function executionBudget() {
  let remaining = 60000;
  const operationContext = {
    remainingMs() {
      assert.equal(this, operationContext);
      return remaining;
    },
  };
  return { operationContext, expire() { remaining = 0; }, expired: () => remaining === 0 };
}

// Observe only this fixture's real I/O; no file result or verifier is replaced.
function observeOwnedIO(t, root, control, after) {
  const calls = [], descriptors = new Map(), restores = [];
  const resolvedRoot = path.resolve(root);
  let active = true;
  const install = (object, name, method = name) => {
    const original = object[name];
    const observed = t.mock.method(object, name, (...args) => {
      const file = typeof args[0] === 'number' ? descriptors.get(args[0]) : args[0];
      const resolved = typeof file === 'string' ? path.resolve(file) : null;
      const owned = resolved === resolvedRoot || resolved?.startsWith(resolvedRoot + path.sep);
      const call = { method, file, late: control.expired() };
      if (owned) calls.push(call);
      const value = Reflect.apply(original, object, args);
      if (method === 'openSync') descriptors.set(value, file);
      if (method === 'closeSync') descriptors.delete(args[0]);
      if (owned) after?.(call, value);
      return value;
    });
    restores.push(() => observed.mock.restore());
  };
  for (const name of ['existsSync', 'accessSync', 'openSync', 'readFileSync',
    'lstatSync', 'statSync', 'fstatSync', 'readSync', 'closeSync']) install(fs, name);
  install(fs.realpathSync, 'native', 'realpathSync.native');
  syncBuiltinESMExports();
  const stop = () => {
    if (!active) return;
    active = false;
    for (const restore of restores.reverse()) restore();
    syncBuiltinESMExports();
  };
  t.after(stop);
  return { calls, stop };
}

function finishArgs(held, requestId, evidence = held.proof) {
  return ['task', 'finish', held.id, '--revision', String(held.revision), '--assignment', held.assignment,
    '--generation', String(held.generation), '--evidence', evidence, '--request-id', requestId];
}

function assertFinishIntent(f, held, receipt) {
  const expected = { projectId: 'finish-fences-fixture', operation: 'finish', targetId: held.id,
    actor: { sessionUuid: f.actor.id, name: f.actor.name, role: null }, expectedRevision: held.revision,
    assignmentId: held.assignment, assignmentGeneration: held.generation,
    input: { verification: { ref: held.proof } } };
  assert.equal(receipt.result.digest, createHash('sha256').update(canonicalJSON(expected)).digest('hex'));
}

for (const [label, evidenceArgs] of [
  ['missing evidence', []],
  ['empty evidence', ['--evidence=']],
]) {
  test('finish rejects ' + label + ' before opening a cold writer', async t => {
    const f = fixture(t), held = await f.ready();
    const db = new DatabaseSync(f.profile.dbPath);
    try { assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
    finally { db.close(); }
    const before = fs.readFileSync(f.profile.dbPath);
    for (const suffix of ['-wal', '-shm']) assert.equal(fs.existsSync(f.profile.dbPath + suffix), false);
    const result = await f.call(['task', 'finish', held.id, '--revision', String(held.revision),
      '--assignment', held.assignment, '--generation', String(held.generation),
      '--request-id', randomUUID(), ...evidenceArgs]);
    // Inspect physical effects before any post-call database read.
    const unchanged = fs.readFileSync(f.profile.dbPath).equals(before);
    const sidecars = ['-wal', '-shm'].map(suffix => fs.existsSync(f.profile.dbPath + suffix));
    const reader = new DatabaseSync(f.profile.dbPath, { readOnly: true });
    let mode;
    try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { reader.close(); }
    const observed = { opens: result.opens, closes: result.closes, taskReads: result.taskReads,
      receiptReads: result.receiptReads, unchanged, mode, sidecars };
    t.diagnostic(label + ': ' + JSON.stringify(observed));
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.equal(result.error.code, 'ARGUMENT_MISSING');
    assert.equal(result.error.message, 'Option --evidence is required.');
    assert.deepEqual(observed, { opens: 0, closes: 0, taskReads: 0, receiptReads: 0,
      unchanged: true, mode: 'delete', sidecars: [false, false] });
  });
}

test('finish keeps caller expiry ahead of missing evidence', async t => {
  const f = fixture(t), held = await f.ready(), control = executionBudget();
  control.expire();
  const io = observeOwnedIO(t, f.root, control);
  let result;
  try {
    result = await f.call(['task', 'finish', held.id, '--request-id', randomUUID()], f.actor, control);
  } finally { io.stop(); }
  assert.equal(result.exitCode, 1);
  assert.equal(result.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result));
  assert.deepEqual([result.opens, result.closes, result.taskReads, result.receiptReads], [0, 0, 0, 0]);
  assert.deepEqual(io.calls, []);
});

test('explicit finish skips the preread and preserves recorded completion', async t => {
  const f = fixture(t);
  const held = await f.ready();
  const requestId = '  finish-key-ø-😀  ';
  const args = finishArgs(held, requestId);
  const control = executionBudget();
  const finished = await f.call(args, f.actor, control);
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(finished.storeContext, control.operationContext);
  assert.deepEqual([finished.opens, finished.closes], [1, 1]);
  assert.equal(finished.result.state, 'completed');
  assert.equal(finished.revision, held.revision + 1);
  assert.equal(finished.taskReads, 0);
  const receipt = f.receipt(requestId);
  assert.equal(finished.requestId, requestId);
  assert.equal(receipt.result.requestId, requestId);
  assertFinishIntent(f, held, receipt);
  const after = f.snapshot(held.id);
  assert.equal(after.task.run, null, 'A verified SHA task requires no synthetic run.');

  fs.writeFileSync(f.artifact, 'Changed after the recorded completion\n');
  f.setClock(Date.parse(held.expiresAt) + 1);
  const replayControl = executionBudget();
  const replay = await f.call(args, f.actor, replayControl);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.storeContext, replayControl.operationContext);
  assert.deepEqual([replay.opens, replay.closes], [1, 1]);
  assert.equal(replay.replayed, true);
  assert.equal(replay.taskReads, 0);
  assert.equal(replay.eventSeq, finished.eventSeq);
  assert.equal(replay.taskId, held.id);
  assert.equal(replay.revision, finished.revision);
  assert.equal(replay.digest, receipt.result.digest);
  assert.deepEqual(replay.result, finished.result);
  assert.deepEqual(f.snapshot(held.id), after);
  const conflict = await f.call(finishArgs(held, requestId, 'verification:changed-intent'));
  assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
  assert.equal(conflict.taskReads, 0);
  assert.deepEqual(f.snapshot(held.id), after);
});

for (const project of ['existing', 'missing']) {
  test('finish rejects an exhausted budget before ' + project + ' project discovery', async t => {
    const f = fixture(t), held = await f.ready(), requestId = randomUUID();
    const before = f.snapshot(held.id), control = executionBudget();
    control.expire();
    const io = observeOwnedIO(t, f.root, control);
    const target = project === 'existing' ? f.root : path.join(f.root, 'missing-project');
    let result;
    try {
      result = await f.call([...finishArgs(held, requestId), '--project', target], f.actor, control);
    } finally { io.stop(); }
    assert.equal(result.exitCode, 1);
    assert.equal(result.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result));
    assert.deepEqual([result.opens, result.closes], [0, 0]);
    assert.deepEqual(io.calls, []);
    assert.equal(f.receipt(requestId), null);
    assert.deepEqual(f.snapshot(held.id), before);
  });
}

test('finish stops its real artifact rehash at the original deadline without committing', async t => {
  const f = fixture(t), held = await f.ready(), requestId = randomUUID();
  const before = f.snapshot(held.id), control = executionBudget();
  const sameArtifact = file => typeof file === 'string' && path.resolve(file) === path.resolve(f.artifact);
  const io = observeOwnedIO(t, f.root, control, (call, count) => {
    if (call.method === 'readSync' && sameArtifact(call.file) && count > 0) control.expire();
  });
  let result;
  try { result = await f.call(finishArgs(held, requestId), f.actor, control); }
  finally { io.stop(); }
  assert.equal(result.exitCode, 1);
  assert.equal(result.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result));
  assert.equal(result.storeContext, control.operationContext);
  assert.deepEqual([result.opens, result.closes], [1, 1]);
  const artifactIO = io.calls.filter(call => sameArtifact(call.file));
  assert.equal(artifactIO.filter(call => call.method === 'readSync').length, 1);
  assert.equal(artifactIO.filter(call => call.method === 'closeSync').length, 1);
  assert.deepEqual(artifactIO.filter(call => call.late && call.method !== 'closeSync'), []);
  assert.equal(f.receipt(requestId), null);
  assert.deepEqual(f.snapshot(held.id), before);
});

for (const missing of ['revision', 'assignment', 'both']) {
  test('finish retains the task preread when missing ' + missing + ' fence', async t => {
    const f = fixture(t);
    const held = await f.ready();
    const requestId = randomUUID();
    const args = ['task', 'finish', held.id, '--evidence', held.proof, '--request-id', requestId,
      ...(missing === 'revision' || missing === 'both' ? [] : ['--revision', String(held.revision)]),
      ...(missing === 'assignment' || missing === 'both' ? [] : ['--assignment', held.assignment])];
    const finished = await f.call(args);
    assert.equal(finished.ok, true, JSON.stringify(finished));
    assert.equal(finished.result.state, 'completed');
    assert.equal(finished.taskReads, 1);
    const receipt = f.receipt(requestId);
    assertFinishIntent(f, held, receipt);
    const replay = await f.call(args);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.taskReads, 0, 'A replay reconstructs original fences without rereading the current task.');
    assert.equal(replay.digest, receipt.result.digest);
    assert.equal(replay.eventSeq, finished.eventSeq);
  });
}

test('explicit finish retains authoritative fences, permission, lease and artifact checks', async t => {
  const f = fixture(t);
  const held = await f.ready();
  const before = f.snapshot(held.id);
  const reject = async (candidate, code, who = f.actor) => {
    const requestId = randomUUID();
    const result = await f.call(finishArgs(candidate, requestId), who);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, code);
    assert.equal(result.taskReads, 0);
    assert.equal(f.receipt(requestId), null);
    assert.deepEqual(f.snapshot(held.id), before);
  };
  await reject({ ...held, revision: held.revision - 1 }, 'REVISION_CONFLICT');
  await reject({ ...held, assignment: randomUUID() }, 'STALE_ASSIGNMENT');
  await reject(held, 'NOT_AUTHORIZED', f.second);
  f.setClock(Date.parse(held.expiresAt));
  await reject(held, 'ASSIGNMENT_EXPIRED');
  f.setClock(NOW);
  fs.writeFileSync(f.artifact, 'Different bytes before finish\n');
  await reject(held, 'ARTIFACT_HASH_MISMATCH');
});

test('explicit finish still rejects stale proof and unresolved questions', async t => {
  const f = fixture(t);
  const held = await f.ready();
  const comment = await f.call(['task', 'comment', held.id, '--text', 'A later revision after verification.']);
  assert.equal(comment.ok, true, JSON.stringify(comment));
  const beforeStale = f.snapshot(held.id);
  const staleRequest = randomUUID();
  const stale = await f.call(finishArgs({ ...held, revision: comment.revision }, staleRequest));
  assert.equal(stale.error.code, 'VERIFICATION_STALE');
  assert.equal(stale.taskReads, 0);
  assert.equal(f.receipt(staleRequest), null);
  assert.deepEqual(f.snapshot(held.id), beforeStale);

  const question = await f.call(['task', 'comment', held.id, '--text', 'Resolve this before completion.', '--question']);
  assert.equal(question.ok, true, JSON.stringify(question));
  const proof = await f.call(['task', 'verify', held.id, '--revision', String(question.revision),
    '--assignment', held.assignment]);
  assert.equal(proof.ok, true, JSON.stringify(proof));
  assert.equal(proof.taskReads, 1);
  const beforeQuestion = f.snapshot(held.id);
  const questionRequest = randomUUID();
  const blocked = await f.call(finishArgs({ ...held, revision: question.revision,
    proof: proof.verificationRef }, questionRequest));
  assert.equal(blocked.error.code, 'OPEN_QUESTIONS');
  assert.equal(blocked.taskReads, 0);
  assert.equal(f.receipt(questionRequest), null);
  assert.deepEqual(f.snapshot(held.id), beforeQuestion);
});

test('explicit technical finish preserves separate author acceptance', async t => {
  const f = fixture(t);
  const held = await f.ready(true);
  const finished = await f.call(finishArgs(held, randomUUID()));
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(finished.taskReads, 0);
  assert.equal(finished.result.state, 'awaiting_author');
  const stored = f.snapshot(held.id).task;
  assert.equal(stored.state, 'awaiting_author');
  assert.ok(stored.lastVerified);
  assert.equal(stored.lastVerified.verification.ref, held.proof);
  assert.equal(stored.lastConfirmed.action, 'technical_acceptance');
  assert.equal(stored.authorAcceptance, null);
});

test('finish validates supplied fences before lookup and reads missing tasks only for valid partial fences', async t => {
  const f = fixture(t);
  // initializeProject creates the profile; the first real write creates the embedded workspace.
  const initialized = await f.call(['task', 'create', '--title', 'Initialize missing-task lookup fixture',
    '--acceptance', 'The existing task remains untouched by missing-task requests.']);
  assert.equal(initialized.ok, true, JSON.stringify(initialized));
  const cases = [
    { revision: '1', assignment: 'assignment-missing', evidence: 'verification:missing', code: 'TASK_NOT_FOUND' },
    { revision: 'not-an-integer', assignment: 'assignment-missing', evidence: 'verification:missing', code: 'ARGUMENT_INVALID' },
    { revision: '1', assignment: 'x'.repeat(201), evidence: 'verification:missing', code: 'ARGUMENT_INVALID' },
    { revision: '1', assignment: 'assignment-missing', code: 'ARGUMENT_MISSING' },
    { revision: '1', assignment: 'assignment-missing', evidence: '', code: 'ARGUMENT_MISSING' },
  ];
  for (const candidate of cases) {
    const requestId = randomUUID();
    const result = await f.call(['task', 'finish', 'missing-task', '--revision', candidate.revision,
      '--assignment', candidate.assignment, '--generation', '1', '--request-id', requestId,
      ...(Object.hasOwn(candidate, 'evidence') ? ['--evidence', candidate.evidence] : [])]);
    assert.equal(result.error.code, candidate.code, JSON.stringify(result));
    assert.equal(result.taskReads, 0);
    assert.equal(f.receipt(requestId), null);
  }
  const before = f.snapshot(initialized.taskId);
  for (const [revision, code, reads] of [
    ['not-an-integer', 'ARGUMENT_INVALID', 0],
    ['1', 'TASK_NOT_FOUND', 1],
  ]) {
    const requestId = randomUUID();
    const partial = await f.call(['task', 'finish', 'missing-task', '--revision', revision,
      '--evidence', 'verification:missing', '--request-id', requestId]);
    assert.equal(partial.error.code, code, JSON.stringify(partial));
    assert.equal(partial.taskReads, reads);
    assert.deepEqual([partial.opens, partial.closes], [reads, reads]);
    assert.equal(f.receipt(requestId), null);
    assert.deepEqual(f.snapshot(initialized.taskId), before);
  }
});
