import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Write budget holder' };
const RECIPIENT = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Write budget recipient' };

function budget() {
  let remaining = 60000;
  const operationContext = { remainingMs() {
    assert.equal(this, operationContext);
    return remaining;
  } };
  return { operationContext, expire() { remaining = 0; } };
}

async function fixture(t, action, decision) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-write-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'cli-write-context' });
  const settings = taskStoreOptions(profile), knownRequests = [];
  const holder = action === 'author-accept' ? RECIPIENT : ACTOR;
  let acceptance = 'Inspect the original caller budget.';
  if (action === 'author-accept') {
    const artifact = Buffer.from('A real artifact before the private author decision.\n');
    fs.writeFileSync(path.join(root, 'artifact.txt'), artifact);
    acceptance = { criterion: { type: 'sha256', artifact: 'artifact.txt',
      expectedSha256: createHash('sha256').update(artifact).digest('hex'), description: 'The exact fixture bytes match.' },
    requiresAuthorAcceptance: true };
  }
  const read = work => {
    const store = openStore(settings);
    try { return work(store); } finally { store.close(); }
  };
  const seed = openStore({ ...settings, initialize: true });
  let task, questionId;
  try {
    const createId = randomUUID();
    knownRequests.push(createId);
    const created = seed.createTask({ id: 'write-budget-' + action, title: 'Private ' + action + ' budget fixture',
      acceptance }, { actor: holder, requestId: createId });
    assert.deepEqual(created.target, { kind: 'task', id: 'write-budget-' + action });
    task = seed.getTask(created.target.id);
    assert.equal(task.revision, created.revision);
    if (action !== 'claim') {
      const claimId = randomUUID();
      knownRequests.push(claimId);
      const claimed = seed.claimTask(task.id, {}, { actor: holder, requestId: claimId,
        expectedRevision: task.revision, assignmentId: null,
        assignmentGeneration: task.assignmentGeneration });
      assert.deepEqual(claimed.target, { kind: 'task', id: task.id });
      task = seed.getTask(claimed.target.id);
      assert.equal(task.revision, claimed.revision);
    }
    if (action.startsWith('question-')) {
      const questionRequest = randomUUID();
      knownRequests.push(questionRequest);
      const questioned = seed.commentTask(task.id, { kind: 'question', text: 'Is the original caller budget retained?' }, {
        actor: RECIPIENT, requestId: questionRequest, expectedRevision: task.revision,
        assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
      });
      assert.deepEqual(questioned.target, { kind: 'task', id: task.id });
      task = seed.getTask(questioned.target.id);
      assert.equal(task.revision, questioned.revision);
      questionId = task.comments.at(-1).id;
      assert.equal(questionId, questioned.result.commentId);
    }
  } finally { seed.close(); }
  if (action === 'author-accept') {
    const prepare = async args => {
      const result = await runCLI([...args, '--project', root], { cwd: root,
        env: { NOMERA_SHIFT_SESSION_ID: holder.sessionUuid, NOMERA_SHIFT_AGENT: holder.name } });
      assert.equal(result.exitCode, 0, result.output);
      const value = JSON.parse(result.output);
      assert.equal(value.ok, true, result.output);
      return value;
    };
    const verification = await prepare(['task', 'verify', task.id]);
    assert.equal(verification.sha256, acceptance.criterion.expectedSha256);
    const finished = await prepare(['task', 'finish', task.id, '--evidence', verification.verificationRef]);
    knownRequests.push(finished.requestId);
    task = read(store => store.getTask(task.id));
    assert.equal(task.state, 'awaiting_author');
    assert.equal(task.authorAcceptance, null);
    assert.equal(task.lastVerified.verification.ref, verification.verificationRef);
    assert.equal(task.assignment.holder.sessionUuid, holder.sessionUuid);
    assert.notEqual(holder.sessionUuid, ACTOR.sessionUuid);
    const profileFile = path.join(root, '.nomera-shift', 'profile.json');
    const selected = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    selected.acceptance.authorSessionIds = [ACTOR.sessionUuid];
    fs.writeFileSync(profileFile, JSON.stringify(selected) + '\n');
  }
  const snapshot = (extra = []) => read(store => ({
    task: store.getTask(task.id), events: store.events({ taskId: task.id, limit: 1000 }),
    receipts: [...knownRequests, ...extra].map(requestId => ({ requestId, value: store.getRequest(requestId) })),
  }));
  const call = async (control, requestId, { target = root, expireAfterFreshReceipt = false, revision, assignment, fieldArgs } = {}) => {
    let taskReads = 0;
    const calls = { opens: 0, closes: 0, receipts: 0, freshReceipts: 0 };
    let storeContext;
    const storeOpenModes = [];
    const operands = fieldArgs ?? (action === 'comment' ? ['--text', 'Keep the original caller deadline.']
      : action === 'transfer' ? ['--to-agent-id', RECIPIENT.sessionUuid,
        '--to-agent', RECIPIENT.name, '--reason', 'A private transfer context fixture.']
        : action === 'question-resolve' ? ['--text', 'The original caller budget was retained.']
          : action === 'author-accept' ? ['--decision', decision, '--evidence', 'private-author-review:' + decision]
            : action === 'bind-resource' ? ['--resource', 'fixture:fenced']
              : action === 'review' ? ['--decision', 'accepted', '--artifact', 'review.txt', '--reason', 'Review fixture.'] : []);
    const result = await runCLI(['task', action, task.id, ...(questionId ? [questionId] : []), '--project', target,
      '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name, '--request-id', requestId,
      ...(revision === undefined ? [] : ['--revision', String(revision)]),
      ...(assignment ? ['--assignment', assignment.id, '--generation', String(assignment.generation)] : []), ...operands], {
      cwd: root, env: {}, operationContext: control.operationContext,
      openStore(options) {
        calls.opens++;
        storeOpenModes.push(options.readOnly ? 'inspection' : 'writer');
        storeContext = options.operationContext;
        const store = openStore(options);
        const getRequestEvidence = store.getRequestEvidence.bind(store), close = store.close.bind(store);
        store.getRequestEvidence = (...args) => {
          calls.receipts++;
          const evidence = getRequestEvidence(...args);
          if (evidence.receipt === null && evidence.committed === null) {
            calls.freshReceipts++;
            if (expireAfterFreshReceipt) control.expire();
          }
          return evidence;
        };
        const getTask = store.getTask.bind(store);
        store.getTask = (...args) => { taskReads++; return getTask(...args); };
        store.close = (...args) => { calls.closes++; return close(...args); };
        return store;
      },
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, value: JSON.parse(result.output), calls, storeContext, taskReads, storeOpenModes };
  };
  return { root, profile, task, call, snapshot };
}

for (const [label, field, fieldArgs, invalidMessage] of [
  ['missing decision', 'decision', ['--evidence', 'author-review:fixture']],
  ['empty decision', 'decision', ['--decision=', '--evidence', 'author-review:fixture']],
  ['missing evidence', 'evidence', ['--decision', 'accepted']],
  ['missing evidence with invalid decision', 'evidence', ['--decision', 'approved']],
  ['both missing', 'decision', []],
  ['empty evidence', 'evidence', ['--decision', 'accepted', '--evidence=']],
  ['invalid decision', 'decision', ['--decision', 'approved', '--evidence', 'author-review:fixture'],
    'decision must be accepted or rejected.'],
  ['whitespace evidence', 'evidence', ['--decision', 'accepted', '--evidence', ' \t\n '],
    'evidence must be a nonempty string of at most 10000 characters.'],
  ['oversized evidence', 'evidence', ['--decision', 'accepted', '--evidence', 'x'.repeat(10001)],
    'evidence must be a nonempty string of at most 10000 characters.'],
]) {
  test('author-accept refuses ' + label + ' before opening a cold writer', async t => {
    const f = await fixture(t, 'author-accept', 'accepted');
    const requestId = randomUUID(), logicalBefore = f.snapshot([requestId]);
    const db = new DatabaseSync(f.profile.dbPath);
    try { assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
    finally { db.close(); }
    const before = fs.readFileSync(f.profile.dbPath);
    for (const suffix of ['-wal', '-shm']) assert.equal(fs.existsSync(f.profile.dbPath + suffix), false);
    const result = await f.call(budget(), requestId, { fieldArgs });
    // Capture physical effects before any post-call database inspection.
    const unchanged = fs.readFileSync(f.profile.dbPath).equals(before);
    const sidecars = ['-wal', '-shm'].map(suffix => fs.existsSync(f.profile.dbPath + suffix));
    const reader = new DatabaseSync(f.profile.dbPath, { readOnly: true });
    let mode;
    try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { reader.close(); }
    const observed = { ...result.calls, taskReads: result.taskReads, storeOpenModes: result.storeOpenModes,
      unchanged, mode, sidecars };
    t.diagnostic(label + ': ' + JSON.stringify({ ...observed, error: result.value.error }));
    assert.deepEqual(f.snapshot([requestId]), logicalBefore, 'No task, event or receipt changes.');
    assert.equal(result.exitCode, 1, JSON.stringify(result.value));
    assert.equal(result.value.error.code, invalidMessage ? 'INVALID_INPUT' : 'ARGUMENT_MISSING');
    assert.equal(result.value.error.message, invalidMessage ?? ('Option --' + field + ' is required.'));
    assert.deepEqual(observed, { opens: 0, closes: 0, receipts: 0, freshReceipts: 0,
      taskReads: 0, storeOpenModes: [], unchanged: true, mode: 'delete', sidecars: [false, false] });
  });
}

for (const decision of ['accepted', 'rejected']) {
  test('author-accept preserves max evidence, authority and replay: ' + decision, async t => {
    const f = await fixture(t, 'author-accept', decision), requestId = randomUUID(), refusedId = randomUUID();
    const evidence = ' \n' + 'x'.repeat(9996) + '\n ';
    assert.equal(evidence.length, 10000);
    const fieldArgs = ['--decision', decision, '--evidence', evidence];
    const first = await f.call(budget(), requestId, { fieldArgs });
    assert.equal(first.exitCode, 0, JSON.stringify(first.value));
    const after = f.snapshot([requestId, refusedId]);
    assert.equal(after.task.authorAcceptance.evidence, evidence);
    assert.equal(after.task.authorAcceptance.decision, decision);
    assert.equal(after.task.state, decision === 'accepted' ? 'completed' : 'open');
    const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
    const selected = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    selected.acceptance.authorSessionIds = [];
    fs.writeFileSync(profileFile, JSON.stringify(selected) + '\n');
    const replay = await f.call(budget(), requestId, { fieldArgs });
    assert.equal(replay.exitCode, 0, JSON.stringify(replay.value));
    assert.equal(replay.value.replayed, true);
    assert.equal(replay.value.eventSeq, first.value.eventSeq);
    const conflict = await f.call(budget(), requestId, {
      fieldArgs: ['--decision', decision, '--evidence', 'y'.repeat(10000)],
    });
    assert.equal(conflict.value.error.code, 'REQUEST_ID_CONFLICT');
    const refused = await f.call(budget(), refusedId, { fieldArgs });
    assert.equal(refused.value.error.code, 'NOT_AUTHORIZED');
    assert.deepEqual(f.snapshot([requestId, refusedId]), after);
  });
}

test('author-accept refuses invalid values before simultaneous stale fences and invalid state', async t => {
  const f = await fixture(t, 'author-accept', 'accepted');
  const completed = await f.call(budget(), randomUUID());
  assert.equal(completed.exitCode, 0, JSON.stringify(completed.value));
  assert.equal(f.snapshot().task.state, 'completed');
  const requestId = randomUUID(), before = f.snapshot([requestId]);
  const stale = { revision: f.task.revision - 1,
    assignment: { id: randomUUID(), generation: f.task.assignmentGeneration + 1 } };
  const db = new DatabaseSync(f.profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }
  const bytes = fs.readFileSync(f.profile.dbPath);
  for (const [fieldArgs, message, details] of [
    [['--decision', 'approved', '--evidence', 'author-review:fixture'],
      'decision must be accepted or rejected.', {}],
    [['--decision', 'accepted', '--evidence', ' \t '],
      'evidence must be a nonempty string of at most 10000 characters.', { field: 'evidence' }],
  ]) {
    const result = await f.call(budget(), requestId, { ...stale, fieldArgs });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.value.error, { code: 'INVALID_INPUT', message, details });
    assert.deepEqual(result.calls, { opens: 0, closes: 0, receipts: 0, freshReceipts: 0 });
    assert.equal(result.taskReads, 0);
    assert.ok(fs.readFileSync(f.profile.dbPath).equals(bytes));
    for (const suffix of ['-wal', '-shm']) assert.equal(fs.existsSync(f.profile.dbPath + suffix), false);
  }
  assert.deepEqual(f.snapshot([requestId]), before);
  const staleValid = await f.call(budget(), requestId, stale);
  assert.equal(staleValid.value.error.code, 'REVISION_CONFLICT');
  const stateValid = await f.call(budget(), requestId);
  assert.equal(stateValid.value.error.code, 'AUTHOR_ACCEPTANCE_NOT_READY');
  assert.deepEqual(f.snapshot([requestId]), before);
});

test('author-accept keeps UTF-16 refusals ahead of invalid values', async t => {
  const f = await fixture(t, 'author-accept', 'accepted'), before = f.snapshot();
  for (const [fieldArgs, field] of [
    [['--decision', 'approved', '--evidence', '\ud800'], 'input.evidence'],
    [['--decision', 'approved\ud800', '--evidence', '   '], 'input.decision'],
  ]) {
    const io = observeProjectIO(t, f.root);
    let result;
    try { result = await f.call(budget(), randomUUID(), { fieldArgs }); }
    finally { io.stop(); }
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.value, { ok: false, dispatched: false, effect: 'absent',
      error: { code: 'UTF8_TEXT_INVALID', field, message: field + ': unpaired UTF-16 surrogate.' } });
    assert.deepEqual(result.calls, { opens: 0, closes: 0, receipts: 0, freshReceipts: 0 });
    assert.equal(result.taskReads, 0);
    assert.deepEqual(io.calls, []);
  }
  assert.deepEqual(f.snapshot(), before);
});

test('author-accept keeps caller expiry ahead of invalid values', async t => {
  const f = await fixture(t, 'author-accept', 'accepted'), control = budget();
  control.expire();
  const io = observeProjectIO(t, f.root);
  let result;
  try {
    result = await f.call(control, randomUUID(), {
      fieldArgs: ['--decision', 'approved', '--evidence', ' '.repeat(10001)],
    });
  } finally { io.stop(); }
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.deepEqual(result.calls, { opens: 0, closes: 0, receipts: 0, freshReceipts: 0 });
  assert.equal(result.taskReads, 0);
  assert.deepEqual(io.calls, []);
});

test('author-accept keeps caller expiry ahead of missing required fields', async t => {
  const f = await fixture(t, 'author-accept', 'accepted'), control = budget();
  control.expire();
  const io = observeProjectIO(t, f.root);
  let result;
  try {
    result = await f.call(control, randomUUID(), { fieldArgs: [] });
  } finally { io.stop(); }
  assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.calls, { opens: 0, closes: 0, receipts: 0, freshReceipts: 0 });
  assert.equal(result.taskReads, 0);
  assert.deepEqual(io.calls, []);
});

for (const action of ['comment', 'question-read', 'question-resolve']) {
  test(action + ' with an explicit revision skips the preliminary task read', async t => {
    const f = await fixture(t, action);
    const request = '  ' + action + '-key-ø-😀  ', stale = randomUUID(), fence = { revision: f.task.revision };
    const fresh = await f.call(budget(), request, fence);
    assert.equal(fresh.exitCode, 0, JSON.stringify(fresh.value));
    const after = f.snapshot([request, stale]);
    assert.equal(after.task.revision, fence.revision + 1);
    assert.ok(after.receipts.at(-2).value?.result);
    assert.equal(after.receipts.at(-1).value, null);
    const replay = await f.call(budget(), request, fence);
    assert.equal(replay.value.replayed, true);
    const rejected = await f.call(budget(), stale, fence);
    assert.equal(rejected.value.error.code, 'REVISION_CONFLICT');
    assert.deepEqual(f.snapshot([request, stale]), after);
    const other = await fixture(t, action);
    const implicit = await other.call(budget(), randomUUID());
    assert.equal(implicit.exitCode, 0, JSON.stringify(implicit.value));
    const reads = [fresh, replay, rejected, implicit].map(item => item.taskReads);
    t.diagnostic('Prereads ' + action + ' ' + JSON.stringify(reads));
    assert.deepEqual(reads, [0, 0, 0, 1]);
  });
}

for (const action of ['bind-resource', 'review', 'author-accept']) {
  test(action + ' with full fences only reads authority inside the service', async t => {
    const f = await fixture(t, action, 'accepted');
    const request = '  ' + action + '-key-ø-😀  ', stale = randomUUID();
    const before = f.snapshot([request, stale]);
    const fences = { revision: f.task.revision, assignment: f.task.assignment };
    const rejected = await f.call(budget(), stale, { ...fences, revision: fences.revision + 1 });
    assert.equal(rejected.value.error.code, 'REVISION_CONFLICT');
    assert.deepEqual(f.snapshot([request, stale]), before);

    const result = await f.call(budget(), request, fences);
    const partial = await fixture(t, action, 'accepted');
    const inferred = await partial.call(budget(), randomUUID(), { revision: partial.task.revision });
    if (action === 'review') {
      for (const value of [result.value, inferred.value]) assert.equal(value.error.code, 'NOT_AUTHORIZED');
      assert.deepEqual(f.snapshot([request, stale]), before);
    } else {
      for (const item of [result, inferred]) assert.equal(item.exitCode, 0, JSON.stringify(item.value));
      const after = f.snapshot([request, stale]);
      assert.equal(after.task.revision, fences.revision + 1);
      const replay = await f.call(budget(), request, fences);
      assert.equal(replay.value.replayed, true);
      assert.equal(replay.taskReads, 0);
      assert.deepEqual(f.snapshot([request, stale]), after);
    }
    const reads = [rejected, result, inferred].map(item => item.taskReads);
    t.diagnostic('Prereads ' + action + ' [stale, complete, inferred] ' + reads);
    assert.deepEqual(reads, [0, 0, 1]);
  });
}

// Observe only real project discovery I/O; no file result or storage result is substituted.
function observeProjectIO(t, root) {
  const calls = [], restores = [];
  let active = true;
  const install = (object, key) => {
    const original = object[key];
    const observed = t.mock.method(object, key, (...args) => {
      const file = typeof args[0] === 'string' ? path.resolve(args[0]) : null;
      if (file === root || file?.startsWith(root + path.sep)) calls.push({ method: key, file });
      return Reflect.apply(original, object, args);
    });
    restores.push(() => observed.mock.restore());
  };
  for (const key of ['existsSync', 'accessSync', 'openSync', 'readFileSync', 'statSync', 'lstatSync']) install(fs, key);
  install(fs.realpathSync, 'native');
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

const scenarios = [
  ...['comment', 'claim', 'transfer', 'question-read', 'question-resolve'].map(action => ({ action })),
  ...['accepted', 'rejected'].map(decision => ({ action: 'author-accept', decision })),
];
for (const { action, decision } of scenarios) {
  const name = decision ? action + ' ' + decision : action;
  test(name + ' retains one caller context through native success and recorded replay', async t => {
    const f = await fixture(t, action, decision), requestId = '  ' + action + '-key-ø-😀  ', control = budget();
    const result = await f.call(control, requestId);
    assert.equal(result.exitCode, 0, JSON.stringify(result.value));
    assert.equal(result.value.ok, true);
    assert.equal(result.storeContext, control.operationContext);
    assert.deepEqual(result.calls, { opens: 1, closes: 1, receipts: 1, freshReceipts: 1 });
    const after = f.snapshot([requestId]);
    assert.ok(after.receipts.at(-1).value?.result, 'The successful request has a real native receipt.');
    assert.equal(result.value.requestId, requestId);
    assert.equal(after.receipts.at(-1).value.result.requestId, requestId);
    assert.equal(after.task.revision, f.task.revision + 1);
    if (action === 'comment') assert.equal(after.task.comments.at(-1).text, 'Keep the original caller deadline.');
    if (action === 'claim') assert.equal(after.task.assignment.holder.sessionUuid, ACTOR.sessionUuid);
    if (action === 'transfer') assert.equal(after.task.assignment.holder.sessionUuid, RECIPIENT.sessionUuid);
    if (action === 'question-read') {
      assert.deepEqual(after.task.comments.at(-1).readBy.map(reader => reader.sessionUuid), [ACTOR.sessionUuid]);
      assert.equal(after.task.comments.at(-1).resolved, false);
    }
    if (action === 'question-resolve') {
      assert.equal(after.task.comments.at(-1).resolved, true);
      assert.equal(after.task.comments.at(-1).resolution.text, 'The original caller budget was retained.');
      assert.equal(after.task.comments.at(-1).resolution.by.sessionUuid, ACTOR.sessionUuid);
    }
    if (action === 'author-accept') {
      assert.equal(after.task.authorAcceptance.decision, decision);
      assert.equal(after.task.authorAcceptance.by.sessionUuid, ACTOR.sessionUuid);
      assert.equal(after.task.authorAcceptance.evidence, 'private-author-review:' + decision);
      assert.equal(after.task.state, decision === 'accepted' ? 'completed' : 'open');
      assert.deepEqual(after.task.assignment, decision === 'accepted' ? f.task.assignment : null);
      assert.equal(after.task.assignmentGeneration, f.task.assignmentGeneration + (decision === 'rejected' ? 1 : 0));
    }
    const replayControl = budget();
    const replay = await f.call(replayControl, requestId);
    assert.equal(replay.exitCode, 0, JSON.stringify(replay.value));
    assert.equal(replay.value.replayed, true);
    assert.equal(replay.storeContext, replayControl.operationContext);
    assert.deepEqual(replay.calls, { opens: 1, closes: 1, receipts: 1, freshReceipts: 0 });
    assert.equal(replay.value.eventSeq, result.value.eventSeq);
    assert.deepEqual(f.snapshot([requestId]), after);
  });

  for (const project of ['existing', 'missing']) {
    test(name + ' refuses an expired caller before ' + project + ' project discovery', async t => {
      const f = await fixture(t, action, decision), requestId = randomUUID(), control = budget();
      const before = f.snapshot([requestId]);
      control.expire();
      const io = observeProjectIO(t, f.root);
      let result;
      try {
        result = await f.call(control, requestId,
          { target: project === 'existing' ? f.root : path.join(f.root, 'missing-project') });
      } finally { io.stop(); }
      assert.equal(result.exitCode, 1, JSON.stringify(result.value));
      assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
      assert.deepEqual(result.calls, { opens: 0, closes: 0, receipts: 0, freshReceipts: 0 });
      assert.deepEqual(io.calls, [], 'An expired caller must not read the selected project.');
      assert.deepEqual(f.snapshot([requestId]), before, 'No task, event or request receipt changes.');
    });
  }

  test(name + ' retains expiry after a real fresh receipt read without committing', async t => {
    const f = await fixture(t, action, decision), requestId = randomUUID(), control = budget();
    const before = f.snapshot([requestId]);
    const result = await f.call(control, requestId, { expireAfterFreshReceipt: true });
    assert.equal(result.exitCode, 1, JSON.stringify(result.value));
    assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
    assert.equal(result.storeContext, control.operationContext);
    assert.deepEqual(result.calls, { opens: 1, closes: 1, receipts: 1, freshReceipts: 1 });
    assert.deepEqual(f.snapshot([requestId]), before, 'The expired fresh request creates no durable effect.');
  });
}

for (const [label, requestId] of [
  ['129 ASCII units', 'r'.repeat(129)],
  ['200 ASCII units', 'r'.repeat(200)],
  ['200 UTF-16 astral units', '😀'.repeat(100)],
  ['200 escaped UTF-16 units', 'r' + '\u0000'.repeat(199)],
]) {
  test('ordinary task mutation preserves the exact request key: ' + label, async t => {
    const f = await fixture(t, 'comment');
    const fences = { revision: f.task.revision };
    const first = await f.call(budget(), requestId, fences);
    assert.equal(first.exitCode, 0, JSON.stringify(first.value));
    assert.equal(first.value.requestId, requestId);
    const after = f.snapshot([requestId]), receipt = after.receipts.at(-1).value;
    assert.equal(receipt.result.requestId, requestId);
    assert.equal(receipt.result.eventSeq, first.value.eventSeq);
    const replay = await f.call(budget(), requestId, fences);
    assert.equal(replay.exitCode, 0, JSON.stringify(replay.value));
    assert.equal(replay.value.replayed, true);
    assert.equal(replay.value.requestId, requestId);
    assert.equal(replay.value.eventSeq, receipt.result.eventSeq);
    assert.deepEqual(f.snapshot([requestId]), after);
  });
}

test('every ordinary task mutation rejects invalid supplied request keys before Store', async t => {
  const f = await fixture(t, 'comment'), before = f.snapshot();
  const actions = ['create', 'comment', 'claim', 'transfer', 'reassign', 'renew',
    'bind-resource', 'review', 'finish', 'question-read', 'question-resolve',
    'author-accept', 'start', 'wait', 'resume'];
  for (const action of actions) {
    for (const requestId of ['', ' \t ', 'r'.repeat(201), '😀'.repeat(100) + 'x']) {
      const result = await runCLI(['task', action, ...(action === 'create' ? [] : [f.task.id]),
        '--project', f.root, '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
        '--request-id', requestId, ...(action === 'renew' ? ['--renewal-number', '0'] : [])], {
        cwd: f.root, env: {},
        openStore() { assert.fail(action + ' must reject the invalid key before Store'); },
      });
      assert.equal(result.exitCode, 1, action + ': ' + result.output);
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
      assert.equal(JSON.parse(result.output).error.code, 'ARGUMENT_INVALID', action);
    }
  }
  assert.deepEqual(f.snapshot(), before);
});

test('ordinary task mutations refuse oversized identity pairs before opening Store', async t => {
  const f = await fixture(t, 'comment'), before = f.snapshot();
  const requestId = 'r' + '\u0000'.repeat(199), taskId = 't' + '\u0000'.repeat(199);
  for (const action of ['create', 'comment', 'claim', 'transfer', 'reassign', 'renew',
    'bind-resource', 'review', 'finish', 'question-read', 'question-resolve',
    'author-accept', 'start', 'wait', 'resume']) {
    const result = await runCLI(['task', action, ...(action === 'create' ? ['--id', taskId] : [taskId]),
      '--project', f.root, '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
      '--request-id', requestId, ...(action === 'renew' ? ['--renewal-number', '0'] : [])], {
      cwd: f.root, env: {},
      openStore() { assert.fail(action + ' must refuse the identity pair before Store'); },
    });
    const reply = JSON.parse(result.output);
    assert.equal(result.exitCode, 1, action);
    assert.equal(reply.kind, 'task-operation-control-refusal', action);
    assert.equal(reply.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED', action);
    assert.equal(reply.requestId, requestId);
    assert.equal(reply.taskId, taskId);
    assert.equal(reply.dispatched, false);
    assert.equal(reply.effect, 'absent');
    assert.equal(Object.hasOwn(reply, 'committed'), false);
  }
  assert.deepEqual(f.snapshot(), before);
});
