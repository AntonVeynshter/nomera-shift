import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';

const person = name => ({ sessionUuid: randomUUID(), name, role: null });
function context(actor, task) {
  return { actor, requestId: randomUUID(), ...(task ? {
    expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}) };
}
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-author-readiness-'));
  const proof = join(directory, 'verified-result.txt');
  const bytes = 'The isolated result satisfies the agreed fixture criterion.\n';
  writeFileSync(proof, bytes);
  const holder = person('Readiness holder'), owner = person('Requirement owner');
  let now = Date.parse('2026-12-13T10:00:00Z');
  const handles = [];
  const settings = { dbPath: join(directory, 'authority.sqlite'), projectId: 'author-readiness-fixture',
    now: () => now, leaseMs: 60000,
    authorize: ({ action, actor }) => ['author_acceptance', 'edit', 'reopen'].includes(action)
      ? actor.sessionUuid === owner.sessionUuid : true,
    verifyEvidence: ({ verification }) => verification?.ref === proof && readFileSync(proof, 'utf8') === bytes,
  };
  const open = initialize => {
    const value = openStore({ ...settings, initialize });
    handles.push(value);
    return value;
  };
  const store = open(true);
  t.after(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const current = result => store.getTask(result.target.id);
  const create = (input = {}) => current(store.createTask({
    title: 'Check current completion conditions at author decision',
    acceptance: { criterion: 'The exact isolated proof file is present.', requiresAuthorAcceptance: true },
    ...input,
  }, context(holder)));
  const finish = task => {
    task = current(store.claimTask(task.id, {}, context(holder, task)));
    return current(store.finishTask(task.id, { verification: { ref: proof } }, context(holder, task)));
  };
  const ready = input => finish(create(input));
  const prerequisite = () => ready({ acceptance: { criterion: 'The exact isolated proof file is present.',
    requiresAuthorAcceptance: false } });
  const question = task => current(store.commentTask(task.id, {
    kind: 'question', text: 'Does the result cover the requirement that remains unresolved?',
  }, context(holder, task)));
  const edit = (task, changes) => current(store.editTask(task.id, changes, context(owner, task)));
  const accept = task => current(store.recordAuthorAcceptance(task.id, {
    decision: 'accepted', evidence: 'fixture:actual-owner-decision',
  }, context(owner, task)));
  return { store, holder, owner, current, create, finish, ready, prerequisite, question, edit, accept,
    open: () => open(false), advance: elapsed => { now += elapsed; } };
}
function durable(store, id) {
  return { task: store.getTask(id), events: store.events({ taskId: id, limit: 1000 }).items };
}
function refuseAcceptance(f, task, code) {
  const before = durable(f.store, task.id), request = context(f.owner, task);
  assert.throws(() => f.store.recordAuthorAcceptance(task.id, {
    decision: 'accepted', evidence: 'fixture:actual-owner-decision',
  }, request), { code });
  assert.deepEqual(durable(f.store, task.id), before, 'A refused decision must not change task or history.');
  assert.equal(f.store.getRequest(request.requestId), null, 'A refused decision must not publish a receipt.');
}

test('author acceptance waits for a late administrative blocker to be cleared', t => {
  const f = fixture(t);
  let task = f.ready();
  task = f.edit(task, { blocker: 'The required external result has not arrived.' });
  assert.equal(task.state, 'awaiting_author');
  refuseAcceptance(f, task, 'TASK_BLOCKED');
  task = f.edit(task, { blocker: null, reason: 'The required external result was received and checked.' });
  assert.equal(f.accept(task).state, 'completed');
});

test('author acceptance sees a late question beyond the short question summary until it is resolved', t => {
  const f = fixture(t);
  let task = f.ready();
  for (let index = 0; index < 3; index++) {
    task = f.question(task);
    task = f.current(f.store.resolveQuestion(task.id, task.comments.at(-1).id,
      { resolution: 'The recorded result answers this earlier question.' }, context(f.owner, task)));
  }
  task = f.question(task);
  const questionId = task.comments.at(-1).id;
  task = f.current(f.store.markQuestionRead(task.id, questionId, context(f.owner, task)));
  refuseAcceptance(f, task, 'OPEN_QUESTIONS');
  task = f.current(f.store.resolveQuestion(task.id, questionId,
    { resolution: 'The actual result covers the requirement; the question is resolved.' }, context(f.owner, task)));
  assert.equal(f.accept(task).state, 'completed');
});

test('author acceptance waits for a reopened prerequisite to complete again', t => {
  const f = fixture(t);
  let dependency = f.prerequisite();
  const task = f.ready({ dependencies: [dependency.id] });
  dependency = f.current(f.store.reopenTask(dependency.id,
    { reason: 'The prerequisite needs correction.' }, context(f.owner, dependency)));
  refuseAcceptance(f, task, 'DEPENDENCY_BLOCKED');
  dependency = f.finish(dependency);
  assert.equal(dependency.state, 'completed');
  assert.equal(f.accept(task).state, 'completed');
});

test('author rejection remains possible with late blockers, questions and an incomplete prerequisite', t => {
  const f = fixture(t);
  let dependency = f.prerequisite();
  let task = f.ready({ dependencies: [dependency.id] });
  dependency = f.current(f.store.reopenTask(dependency.id,
    { reason: 'The prerequisite must be corrected.' }, context(f.owner, dependency)));
  task = f.question(task);
  task = f.edit(task, { blocker: 'The delivered result still needs correction.' });
  f.advance(60001);
  const rejected = f.current(f.store.recordAuthorAcceptance(task.id, {
    decision: 'rejected', evidence: 'fixture:owner-requires-correction',
  }, context(f.owner, task)));
  assert.equal(rejected.state, 'open');
  assert.equal(rejected.authorAcceptance.decision, 'rejected');
  assert.equal(rejected.assignment, null);
  assert.equal(rejected.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(rejected.blocker, task.blocker);
  assert.deepEqual(rejected.comments, task.comments);
  assert.equal(f.store.getTask(dependency.id).state, 'open');
});

test('neutral notes and an expired holder lease do not introduce a new author acceptance gate', t => {
  const f = fixture(t);
  let task = f.ready();
  const verification = task.lastVerified;
  task = f.current(f.store.commentTask(task.id, { text: 'The already checked result is ready for its owner.' },
    context(f.holder, task)));
  f.advance(60001);
  const accepted = f.accept(task);
  assert.equal(accepted.state, 'completed');
  assert.deepEqual(accepted.lastVerified, verification);
  assert.equal(accepted.authorAcceptance.by.sessionUuid, f.owner.sessionUuid);
});

test('exact author-decision replay remains historical after reopening and a new unresolved question', t => {
  const f = fixture(t);
  let task = f.ready();
  const input = { decision: 'accepted', evidence: 'fixture:original-owner-decision' };
  const request = context(f.owner, task);
  const accepted = f.store.recordAuthorAcceptance(task.id, input, request, { includeOutcome: true });
  assert.equal(accepted.replayed, false);
  task = f.current(accepted.result);
  task = f.current(f.store.reopenTask(task.id,
    { reason: 'A new requirement needs work.' }, context(f.owner, task)));
  task = f.question(task);
  const before = durable(f.store, task.id);
  const replay = f.store.recordAuthorAcceptance(task.id, input, request, { includeOutcome: true });
  assert.deepEqual(replay, { result: accepted.result, replayed: true });
  assert.deepEqual(durable(f.store, task.id), before);
  assert.equal(f.store.getTask(task.id).state, 'open');
});

for (const kind of ['question', 'dependency']) {
  test('author acceptance guards a ' + kind + ' change after planning and before the writer', t => {
    const f = fixture(t);
    const dependency = f.prerequisite();
    const task = f.ready({ dependencies: [dependency.id] });
    const peer = f.open(), request = context(f.owner, task);
    const before = durable(f.store, task.id);
    const nativeExec = DatabaseSync.prototype.exec;
    let changed = false;
    DatabaseSync.prototype.exec = function (sql, ...args) {
      if (!changed && String(sql).trim() === 'BEGIN IMMEDIATE') {
        changed = true;
        if (kind === 'question') {
          peer.commentTask(task.id, { kind: 'question', text: 'This question arrived before the author commit.' },
            context(f.holder, peer.getTask(task.id)));
        } else {
          peer.reopenTask(dependency.id, { reason: 'The prerequisite changed before the author commit.' },
            context(f.owner, peer.getTask(dependency.id)));
        }
      }
      return Reflect.apply(nativeExec, this, [sql, ...args]);
    };
    try {
      assert.throws(() => f.store.recordAuthorAcceptance(task.id, {
        decision: 'accepted', evidence: 'fixture:actual-owner-decision',
      }, request), { code: kind === 'question' ? 'REVISION_CONFLICT' : 'STORE_BUSY' });
    } finally { DatabaseSync.prototype.exec = nativeExec; }
    assert.equal(changed, true, 'A real peer mutation must occur before native writer acquisition.');
    const after = durable(f.store, task.id);
    assert.equal(after.task.state, 'awaiting_author');
    assert.equal(after.task.authorAcceptance, null);
    assert.equal(f.store.getRequest(request.requestId), null);
    assert.equal(after.events.filter(event => event.action === 'author_acceptance').length, 0);
    if (kind === 'dependency') {
      assert.deepEqual(after, before, 'Only the prerequisite may change on dependency conflict.');
      assert.equal(peer.getTask(dependency.id).state, 'open');
    } else {
      assert.equal(after.task.comments.at(-1).resolved, false);
      assert.equal(after.events.length, before.events.length + 1, 'Only the peer question event is committed.');
    }
  });
}
