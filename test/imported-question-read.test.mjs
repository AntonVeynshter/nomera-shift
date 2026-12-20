import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initializeProject } from '../src/profile-composition.mjs';
import { canonicalJSON } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const BIN = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const OWNER = { sessionUuid: '83ea734c-a248-4dde-bd68-15a04d28bdb8', name: 'Imported question reader', role: null };
const FOREIGN = { sessionUuid: 'a4ea5752-142c-43c1-817c-e5f60e963f6b', name: 'Other question reader', role: null };
const hash = value => createHash('sha256').update(value).digest('hex');

function fixture(t, uppercase, questionId = 'question-unread') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-imported-question-read-')));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(projectRoot);
  const profile = initializeProject(projectRoot, { id: 'imported-question-read-fixture' });
  const options = { dbPath: profile.dbPath, projectId: profile.projectId };
  const source = createSqliteClient({ ...options, dbPath: path.join(root, 'seed.sqlite') });
  const target = createSqliteClient(options);
  let task;
  try {
    source.call('init');
    const snapshot = source.call('snapshot'), now = Date.now();
    const at = new Date(now - 30000).toISOString();
    const readerId = actor => uppercase ? actor.sessionUuid.toUpperCase() : actor.sessionUuid;
    task = {
      id: 'imported-question-reader', projectId: profile.projectId, revision: 1,
      title: 'Retain the same imported readers', state: 'in_progress', priority: 2,
      role: null, resource: null, dependencies: [],
      acceptance: { criterion: 'Keep the original questions and responsibility.', requiresAuthorAcceptance: false },
      source: 'fixture://imported-question-read/original', assignmentGeneration: 1,
      assignment: {
        id: 'imported-question-assignment', generation: 1, renewalNumber: 2, holder: { ...OWNER },
        claimedAt: new Date(now - 240000).toISOString(),
        expiresAt: new Date(now + 600000).toISOString(),
      },
      comments: [
        {
          id: 'question-already-read', kind: 'question', text: 'Was the original result checked?',
          author: { ...FOREIGN }, createdAt: new Date(now - 120000).toISOString(),
          readBy: [
            { sessionUuid: readerId(OWNER), at: new Date(now - 90000).toISOString() },
            { sessionUuid: readerId(FOREIGN), at: new Date(now - 60000).toISOString() },
          ],
          resolved: false, resolution: null,
        },
        {
          id: questionId, kind: 'question', text: 'Is the second question resolved?',
          author: { ...OWNER }, createdAt: new Date(now - 45000).toISOString(),
          readBy: [], resolved: false, resolution: null,
        },
      ],
      run: null,
      runHistory: [{ runId: 'historical-imported-run', state: 'completed', receiptRef: 'fixture://old-run' }],
      blocker: null, nextAction: 'Read the retained questions.',
      lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
      createdAt: new Date(now - 300000).toISOString(), updatedAt: at,
    };
    const requestId = randomUUID(), eventSeq = snapshot.ledger.seq + 1;
    const request = {
      projectId: profile.projectId, operation: 'create', targetId: null, actor: OWNER,
      expectedRevision: null, assignmentId: null,
      input: { id: task.id, patch: {
        state: task.state, assignmentGeneration: 1,
        assignment: structuredClone(task.assignment), comments: structuredClone(task.comments),
      } },
    };
    const requestCanonical = canonicalJSON(request), result = { task, eventSeq, requestId };
    // The existing native planner fixture records the original reader bytes
    // before supported export/import. Neither the document nor authority is patched.
    const committed = source.call('commit', {
      expectedLedger: structuredClone(snapshot.ledger),
      target: { id: task.id, expectedNativeRevision: null, task },
      readGuards: [], resourceChanges: [],
      event: {
        seq: eventSeq, id: randomUUID(), projectId: profile.projectId, taskId: task.id,
        action: 'create', at, actor: OWNER, beforeRevision: 0, afterRevision: 1,
        details: { requestId, stateBefore: null, stateAfter: task.state,
          assignmentBefore: null, assignmentAfter: task.assignment.id },
      },
      receipt: { requestId, digest: hash(requestCanonical), operation: 'create', at, requestCanonical, result },
    });
    assert.equal(committed.replayed, false);
    assert.deepEqual(committed.result, {
      requestId, digest: hash(requestCanonical), operation: 'create', actorId: OWNER.sessionUuid,
      projectId: profile.projectId, target: { kind: 'task', id: task.id }, revision: task.revision,
      at, expiresAt: new Date(Date.parse(at) + 86400000).toISOString(), eventSeq, result: { state: task.state },
    });
    assert.deepEqual(source.call('getTask', { taskId: task.id }).task, task);
    const data = source.call('export');
    target.call('init');
    assert.deepEqual(target.call('import', { data }), { projectId: profile.projectId, imported: true });
    assert.deepEqual(target.call('export'), data);
    assert.deepEqual(target.call('getTask', { taskId: task.id }).task, task);
  } finally {
    source.close();
    target.close();
  }
  const read = operation => {
    const client = createSqliteClient({ ...options, readOnly: true });
    try { return operation(client); } finally { client.close(); }
  };
  const call = args => {
    const startedAt = Date.now();
    const result = spawnSync(process.execPath, [BIN, '--project', projectRoot,
      '--agent-id', OWNER.sessionUuid, '--agent', OWNER.name, ...args], {
      cwd: projectRoot, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
    });
    const endedAt = Date.now();
    assert.equal(result.error, undefined, result.stderr);
    assert.equal(result.signal, null, result.stderr);
    assert.ok(Buffer.byteLength(result.stdout) <= 2048, 'Actual CLI output stays within its UTF-8 bound.');
    return { status: result.status, reply: JSON.parse(result.stdout), startedAt, endedAt };
  };
  assert.equal(task.assignment.holder.sessionUuid, OWNER.sessionUuid);
  assert.equal(task.comments[0].readBy[0].sessionUuid,
    uppercase ? OWNER.sessionUuid.toUpperCase() : OWNER.sessionUuid);
  assert.equal(task.comments[0].readBy[1].sessionUuid,
    uppercase ? FOREIGN.sessionUuid.toUpperCase() : FOREIGN.sessionUuid);
  return {
    task, profile, profileBytes: fs.readFileSync(profile.profileFile), call,
    exported: () => read(client => client.call('export')),
    receipt: requestId => read(client => client.call('getRequest', { requestId }).receipt),
  };
}

function assertAwareness(reply) {
  const questions = reply.task.unresolvedQuestions;
  assert.equal(questions.count, 2);
  assert.equal(questions.readCount, 1);
  assert.equal(questions.items.length, 2);
  assert.equal(questions.items[0].id, 'question-already-read');
  assert.equal(questions.items[0].read, true);
  assert.equal(questions.items[1].id, 'question-unread');
  assert.equal(questions.items[1].read, false);
}

for (const uppercase of [false, true]) {
  const label = uppercase ? 'uppercase' : 'lowercase';

  test('actual CLI show recognizes imported ' + label + ' question awareness without changing authority', t => {
    const f = fixture(t, uppercase), before = f.exported();
    const shown = f.call(['task', 'show', f.task.id]);
    assert.equal(shown.status, 0, JSON.stringify(shown.reply));
    assert.equal(shown.reply.ok, true);
    assert.deepEqual(f.exported(), before, 'Showing awareness preserves every authoritative record.');
    assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
    assertAwareness(shown.reply);
  });

  test('actual CLI question-read replaces an imported ' + label + ' mark for the same UUID', t => {
    const f = fixture(t, uppercase), original = f.task, before = f.exported();
    const question = original.comments[0], foreignMark = question.readBy[1];
    const requestId = randomUUID();
    const args = ['task', 'question-read', original.id, question.id, '--request-id', requestId];
    // This separate case reaches the writer without a preceding awareness assertion.
    const marked = f.call(args);
    assert.equal(marked.status, 0, JSON.stringify(marked.reply));
    assert.equal(marked.reply.ok, true);
    assert.equal(marked.reply.requestId, requestId);
    const after = f.exported(), current = after.tasks.find(row => row.task.id === original.id).task;
    const currentQuestion = current.comments[0];
    const ownMarks = currentQuestion.readBy.filter(item => item.sessionUuid.toLowerCase() === OWNER.sessionUuid);
    const foreignMarks = currentQuestion.readBy.filter(item => item.sessionUuid.toLowerCase() === FOREIGN.sessionUuid);
    assert.equal(ownMarks.length, 1, 'One logical reader has one current awareness mark.');
    assert.equal(foreignMarks.length, 1);
    assert.equal(currentQuestion.readBy.length, 2);
    const ownMark = ownMarks[0];
    assert.equal(ownMark.sessionUuid, OWNER.sessionUuid);
    assert.notEqual(ownMark.at, question.readBy[0].at);
    assert.ok(Date.parse(ownMark.at) >= marked.startedAt);
    assert.ok(Date.parse(ownMark.at) <= marked.endedAt);
    assert.deepEqual(foreignMarks[0], foreignMark, 'The other reader retains exact original UUID bytes and time.');
    assert.deepEqual(current, {
      ...original, revision: original.revision + 1, updatedAt: current.updatedAt,
      comments: [{ ...question, readBy: [foreignMark, ownMark] }, original.comments[1]],
    });
    assert.deepEqual(current.assignment, original.assignment);
    assert.ok(Date.parse(current.assignment.expiresAt) > marked.endedAt);
    assert.equal(current.comments.every(item => item.resolved === false && item.resolution === null), true);
    const shown = f.call(['task', 'show', original.id]);
    assert.equal(shown.status, 0, JSON.stringify(shown.reply));
    assertAwareness(shown.reply);

    const committed = f.receipt(requestId);
    const digest = hash(canonicalJSON({ projectId: original.projectId, operation: 'question_read',
      targetId: original.id, actor: OWNER, expectedRevision: original.revision,
      assignmentId: null, input: { questionId: question.id } }));
    assert.equal(committed.digest, digest);
    assert.equal(committed.result.digest, digest);
    assert.equal(committed.result.operation, 'question_read');
    assert.equal(committed.result.actorId, OWNER.sessionUuid);
    assert.equal(committed.result.revision, current.revision);
    assert.equal(committed.result.eventSeq, after.events.at(-1).seq);
    assert.deepEqual(committed.result.target, { kind: 'task', id: original.id });
    assert.deepEqual(committed.result.result, { state: current.state, questionId: question.id });
    assert.equal(marked.reply.revision, current.revision);
    assert.equal(marked.reply.digest, digest);
    assert.equal(after.tasks.length, before.tasks.length);
    assert.equal(after.events.length, before.events.length + 1);
    assert.deepEqual(after.events.slice(0, before.events.length), before.events);
    assert.equal(after.events.at(-1).action, 'question_read');
    assert.equal(after.events.at(-1).details.questionId, question.id);
    assert.equal(after.receipts.length, before.receipts.length + 1);
    for (const receipt of before.receipts) {
      assert.deepEqual(after.receipts.find(row => row.requestId === receipt.requestId), receipt,
        'The original imported request retains its exact question history.');
    }
    assert.deepEqual(after.resources, before.resources);
    assert.deepEqual(after.rolePolicy, before.rolePolicy);
    assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);

    const staleRequest = randomUUID();
    const stale = f.call(['task', 'question-read', original.id, question.id,
      '--request-id', staleRequest, '--revision', String(original.revision)]);
    assert.equal(stale.status, 1);
    assert.equal(stale.reply.ok, false);
    assert.equal(stale.reply.error.code, 'REVISION_CONFLICT');
    assert.deepEqual(f.exported(), after, 'A stale reader revision changes nothing.');
    assert.equal(f.receipt(staleRequest), null);

    const replay = f.call(args);
    assert.equal(replay.status, 0, JSON.stringify(replay.reply));
    assert.equal(replay.reply.ok, true);
    assert.equal(replay.reply.replayed, true);
    assert.equal(replay.reply.requestId, requestId);
    assert.equal(replay.reply.eventSeq, marked.reply.eventSeq);
    assert.deepEqual(replay.reply, { ...marked.reply, replayed: true });
    assert.deepEqual(f.exported(), after, 'Exact request replay does not refresh awareness or append history.');
    assert.deepEqual(f.receipt(requestId), committed);
    assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
  });
}

const nativeQuestionIds = [
  ['129 ASCII units', 'q'.repeat(129)],
  ['200 ASCII units', 'q'.repeat(200)],
  ['Unicode and surrounding whitespace', '  question-ø 😀  '],
  ['slash', 'question/room'],
  ['leading dot', '.question'],
  ['200 supplementary UTF-16 units', '😀'.repeat(100)],
];

for (const action of ['question-read', 'question-resolve']) {
  for (const [label, questionId] of nativeQuestionIds) {
    test('actual CLI ' + action + ' preserves imported ' + label + ' question ID and exact replay', t => {
      const f = fixture(t, false, questionId), original = f.task, before = f.exported();
      const question = original.comments[1], requestId = '  question-domain-' + randomUUID() + '  ';
      const resolution = 'The retained question was checked.';
      const operation = action.replace('-', '_');
      const input = action === 'question-read' ? { questionId } : { resolution, questionId };
      const args = ['task', action, original.id, questionId, '--request-id', requestId,
        ...(action === 'question-resolve' ? ['--text', resolution] : [])];
      assert.equal(question.id, questionId);
      assert.equal(questionId.trim().length > 0 && questionId.length <= 200, true);
      assert.equal(f.receipt(requestId), null);

      const changed = f.call(args);
      assert.equal(changed.status, 0, JSON.stringify(changed.reply));
      assert.equal(changed.reply.ok, true);
      assert.equal(changed.reply.requestId, requestId);
      const after = f.exported(), current = after.tasks.find(row => row.task.id === original.id).task;
      const currentQuestion = current.comments[1];
      assert.equal(currentQuestion.id, questionId, 'The complete imported question ID is preserved verbatim.');
      let expectedQuestion;
      if (action === 'question-read') {
        assert.equal(currentQuestion.readBy.length, 1);
        const mark = currentQuestion.readBy[0];
        assert.equal(mark.sessionUuid, OWNER.sessionUuid);
        assert.ok(Date.parse(mark.at) >= changed.startedAt && Date.parse(mark.at) <= changed.endedAt);
        expectedQuestion = { ...question, readBy: [mark] };
      } else {
        const answer = currentQuestion.resolution;
        assert.equal(answer.text, resolution);
        assert.deepEqual(answer.by, OWNER);
        assert.ok(Date.parse(answer.at) >= changed.startedAt && Date.parse(answer.at) <= changed.endedAt);
        expectedQuestion = { ...question, resolved: true, resolution: answer };
      }
      assert.deepEqual(current, {
        ...original, revision: original.revision + 1, updatedAt: current.updatedAt,
        ...(action === 'question-resolve' && {
          nextUpdate: { source: 'answer', at: expectedQuestion.resolution.at, excerpt: 'Question answered' },
          lastHolderWork: { action: 'question_resolve', at: expectedQuestion.resolution.at },
        }),
        comments: [original.comments[0], expectedQuestion],
      }, 'Only resolution updates the plan and records work by the holder.');
      assert.deepEqual(current.assignment, original.assignment);
      assert.ok(Date.parse(current.assignment.expiresAt) > changed.endedAt);

      const committed = f.receipt(requestId);
      const digest = hash(canonicalJSON({ projectId: original.projectId, operation,
        targetId: original.id, actor: OWNER, expectedRevision: original.revision,
        assignmentId: null, input }));
      assert.equal(committed.requestId, requestId);
      assert.equal(committed.digest, digest);
      assert.equal(committed.result.digest, digest);
      assert.equal(committed.result.requestId, requestId);
      assert.equal(committed.result.operation, operation);
      assert.equal(committed.result.actorId, OWNER.sessionUuid);
      assert.equal(committed.result.revision, current.revision);
      assert.equal(committed.result.eventSeq, after.events.at(-1).seq);
      assert.deepEqual(committed.result.target, { kind: 'task', id: original.id });
      assert.deepEqual(committed.result.result, { state: current.state, questionId });
      assert.equal(changed.reply.digest, digest);
      assert.equal(changed.reply.revision, current.revision);
      assert.equal(changed.reply.eventSeq, committed.result.eventSeq);
      assert.equal(after.tasks.length, before.tasks.length);
      assert.equal(after.events.length, before.events.length + 1);
      assert.deepEqual(after.events.slice(0, before.events.length), before.events);
      assert.equal(after.events.at(-1).action, operation);
      assert.equal(after.events.at(-1).details.questionId, questionId);
      assert.equal(after.receipts.length, before.receipts.length + 1);
      for (const receipt of before.receipts) {
        assert.deepEqual(after.receipts.find(row => row.requestId === receipt.requestId), receipt,
          'Existing imported receipts retain their original question bytes.');
      }
      assert.deepEqual(after.resources, before.resources);
      assert.deepEqual(after.rolePolicy, before.rolePolicy);
      assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);

      const replay = f.call(args);
      assert.equal(replay.status, 0, JSON.stringify(replay.reply));
      assert.deepEqual(replay.reply, { ...changed.reply, replayed: true });
      assert.deepEqual(f.exported(), after, 'Replay adds no event, receipt, read mark or resolution.');
      assert.deepEqual(f.receipt(requestId), committed);
      assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
    });
  }
}
