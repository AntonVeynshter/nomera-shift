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
const OWNER = { sessionUuid: '83ea734c-a248-4dde-bd68-15a04d28bdb8', name: 'Imported CLI holder', role: null };
const FOREIGN = { sessionUuid: 'a4ea5752-142c-43c1-817c-e5f60e963f6b', name: 'Other CLI holder', role: null };
const hash = value => createHash('sha256').update(value).digest('hex');

function fixture(t, uppercase, assignmentId = 'imported-holder-assignment', { forRoleJoin = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-imported-holder-cli-')));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(projectRoot);
  const profile = initializeProject(projectRoot, { id: 'imported-holder-cli-fixture' });
  if (forRoleJoin) {
    const configuration = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
    configuration.roles = [{ id: 'available-fixture-role', capacity: 1 }];
    fs.writeFileSync(profile.profileFile, JSON.stringify(configuration) + '\n');
  }
  const options = { dbPath: profile.dbPath, projectId: profile.projectId };
  const source = createSqliteClient({ ...options, dbPath: path.join(root, 'seed.sqlite') });
  const target = createSqliteClient(options);
  let task;
  try {
    source.call('init');
    const snapshot = source.call('snapshot');
    const now = Date.now(), at = new Date(now).toISOString();
    task = {
      id: 'imported-holder', projectId: profile.projectId, revision: 1,
      title: 'Renew the same imported holder', state: 'in_progress', priority: 2,
      role: null, resource: null, dependencies: [],
      acceptance: { criterion: 'Retain imported responsibility.', requiresAuthorAcceptance: false },
      source: 'fixture://imported-holder-cli/original', assignmentGeneration: 1,
      assignment: {
        id: assignmentId, generation: 1, renewalNumber: 7,
        holder: { ...OWNER, sessionUuid: uppercase ? OWNER.sessionUuid.toUpperCase() : OWNER.sessionUuid },
        claimedAt: new Date(now - 5000).toISOString(),
        // Ordinary child CLI calls use the real Store clock.
        expiresAt: new Date(now + 600000).toISOString(),
      },
      comments: [{ id: 'retained-comment', kind: 'note', text: 'Retained imported history.', actor: OWNER }],
      run: null, runHistory: [], blocker: null, nextAction: 'Continue the same work.',
      lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
      createdAt: at, updatedAt: at,
    };
    const requestId = randomUUID(), eventSeq = snapshot.ledger.seq + 1;
    const request = {
      projectId: profile.projectId, operation: 'create', targetId: null, actor: OWNER,
      expectedRevision: null, assignmentId: null,
      input: { id: task.id, patch: {
        state: task.state, assignmentGeneration: 1, assignment: structuredClone(task.assignment),
      } },
    };
    const requestCanonical = canonicalJSON(request);
    const result = { task, eventSeq, requestId };
    // Use the existing sqlite-projection trusted planner fixture, then the
    // supported export/import boundary; no SQL update or projection backfill.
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
      receipt: { requestId, digest: hash(requestCanonical),
        operation: 'create', at, requestCanonical, result },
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
  const exported = () => read(client => client.call('export'));
  const receipt = requestId => read(client => client.call('getRequest', { requestId }).receipt);
  const profileBytes = fs.readFileSync(profile.profileFile);
  const invoke = (command, requestId, flags = [], actor = OWNER) => {
    assert.ok(Date.parse(task.assignment.expiresAt) > Date.now(),
      'The imported assignment must be live at the ordinary CLI clock.');
    const startedAt = Date.now();
    const result = spawnSync(process.execPath, [BIN, '--project', projectRoot,
      '--agent-id', actor.sessionUuid, '--agent', actor.name,
      ...command, '--request-id', requestId, ...flags], {
      cwd: projectRoot, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
    });
    const endedAt = Date.now();
    assert.equal(result.error, undefined, result.stderr);
    assert.equal(result.signal, null, result.stderr);
    return { status: result.status, reply: JSON.parse(result.stdout), startedAt, endedAt };
  };
  const renew = (requestId, flags, actor) => invoke(['task', 'renew', task.id,
    '--renewal-number', String(task.assignment.renewalNumber),
    '--progress', 'The same holder records progress.',
    '--evidence', 'fixture://imported-holder-cli/progress'], requestId, flags, actor);
  const join = (requestId, flags, actor) => invoke(['role', 'join'], requestId, flags, actor);
  return { task, profile, profileBytes, exported, receipt, renew, join };
}

for (const uppercase of [false, true]) {
  test('ordinary CLI renew retains an imported ' + (uppercase ? 'uppercase' : 'lowercase') + ' holder', t => {
    const f = fixture(t, uppercase);
    const original = f.task;
    assert.equal(original.assignment.holder.sessionUuid,
      uppercase ? OWNER.sessionUuid.toUpperCase() : OWNER.sessionUuid);
    const fences = generation => ['--revision', String(original.revision),
      '--assignment', original.assignment.id, '--generation', String(generation)];
    const refuse = (flags, actor) => {
      const before = f.exported(), requestId = randomUUID();
      const result = f.renew(requestId, flags, actor);
      assert.equal(result.status, 1);
      assert.equal(result.reply.ok, false);
      assert.equal(result.reply.error.code, 'STALE_ASSIGNMENT');
      assert.ok(Date.parse(original.assignment.expiresAt) > result.endedAt);
      assert.deepEqual(f.exported(), before, 'A refusal preserves every authoritative record.');
      assert.equal(f.receipt(requestId), null);
      assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
    };
    refuse(fences(original.assignmentGeneration), FOREIGN);
    refuse(fences(original.assignmentGeneration + 1), OWNER);

    const before = f.exported(), requestId = randomUUID();
    const observed = fences(original.assignmentGeneration);
    const renewed = f.renew(requestId, observed);
    assert.equal(renewed.status, 0, JSON.stringify(renewed.reply));
    assert.equal(renewed.reply.ok, true);
    assert.equal(renewed.reply.requestId, requestId);
    const after = f.exported();
    const current = after.tasks.find(row => row.task.id === original.id).task;
    assert.equal(current.revision, original.revision);
    assert.equal(current.assignment.renewalNumber, original.assignment.renewalNumber + 1);
    assert.equal(current.assignmentGeneration, original.assignmentGeneration);
    assert.equal(current.assignment.id, original.assignment.id);
    assert.equal(current.assignment.generation, original.assignment.generation);
    assert.deepEqual(current.assignment.holder, original.assignment.holder);
    assert.ok(Date.parse(current.assignment.expiresAt) > renewed.endedAt);
    assert.ok(Date.parse(current.assignment.renewedAt) >= renewed.startedAt);
    assert.ok(Date.parse(current.assignment.renewedAt) <= renewed.endedAt);
    assert.deepEqual(current, { ...original,
      nextUpdate: { source: 'progress', at: current.assignment.renewedAt, excerpt: 'The same holder records progress.' },
      updatedAt: current.updatedAt, assignment: { ...original.assignment,
        renewalNumber: original.assignment.renewalNumber + 1,
        progress: 'The same holder records progress.', evidence: 'fixture://imported-holder-cli/progress',
        progressRef: { requestId },
        expiresAt: current.assignment.expiresAt, renewedAt: current.assignment.renewedAt } });
    const committed = f.receipt(requestId);
    assert.ok(committed);
    const digest = hash(canonicalJSON({ projectId: original.projectId, operation: 'renew',
      targetId: original.id, actor: OWNER, expectedRevision: original.revision,
      assignmentId: original.assignment.id, assignmentGeneration: original.assignmentGeneration,
      expectedRenewalNumber: original.assignment.renewalNumber, input: {
        progress: 'The same holder records progress.', evidence: 'fixture://imported-holder-cli/progress',
      } }));
    assert.equal(committed.digest, digest);
    assert.equal(committed.result.digest, digest);
    assert.equal(committed.result.actorId, OWNER.sessionUuid);
    assert.equal(committed.result.operation, 'renew');
    assert.equal(committed.result.revision, original.revision);
    assert.deepEqual(committed.result.target, { kind: 'task', id: original.id });
    assert.deepEqual(committed.result.result, { state: current.state, assignmentId: original.assignment.id,
      assignmentGeneration: original.assignmentGeneration, renewalNumber: current.assignment.renewalNumber,
      expiresAt: current.assignment.expiresAt });
    assert.equal(renewed.reply.digest, digest);
    assert.equal(renewed.reply.result.renewalNumber, current.assignment.renewalNumber);
    assert.equal(renewed.reply.eventSeq, null);
    assert.equal(committed.result.eventSeq, null);
    assert.deepEqual(after.events, before.events, 'A renewal does not append an event.');
    assert.equal(after.receipts.length, before.receipts.length + 1);
    for (const receipt of before.receipts) {
      assert.deepEqual(after.receipts.find(row => row.requestId === receipt.requestId), receipt);
    }
    assert.deepEqual(after.resources, before.resources);
    assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);

    const replay = f.renew(requestId, observed);
    assert.equal(replay.status, 0, JSON.stringify(replay.reply));
    assert.equal(replay.reply.ok, true);
    assert.equal(replay.reply.requestId, requestId);
    assert.equal(replay.reply.eventSeq, renewed.reply.eventSeq);
    assert.deepEqual(replay.reply, { ...renewed.reply, replayed: true });
    assert.deepEqual(f.exported(), after, 'Exact replay performs no further authoritative mutation.');
    assert.deepEqual(f.receipt(requestId), committed);
    assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
  });
}


const nativeAssignmentIds = [
  ['129 UTF-16 units', 'a'.repeat(129)],
  ['200 UTF-16 units', 'a'.repeat(200)],
  ['Unicode at 200 UTF-16 units', 'ø'.repeat(198) + '🚀'],
  ['internal spaces', 'imported assignment with spaces'],
];

for (const [label, assignmentId] of nativeAssignmentIds) {
  for (const action of ['renew', 'join']) {
    test('ordinary CLI ' + action + ' preserves imported assignment ' + label + ' and exact replay', t => {
      const f = fixture(t, false, assignmentId, { forRoleJoin: action === 'join' }), original = f.task;
      const before = f.exported(), requestId = randomUUID();
      const flags = ['--revision', String(original.revision), '--assignment', original.assignment.id,
        '--generation', String(original.assignmentGeneration)];
      const first = f[action](requestId, flags);
      t.diagnostic(JSON.stringify({ action, assignmentUtf16: assignmentId.length,
        status: first.status, code: first.reply.error?.code ?? null }));
      assert.equal(first.status, 0, JSON.stringify(first.reply));
      assert.equal(first.reply.ok, true);
      assert.equal(first.reply.requestId, requestId);
      assert.equal(first.reply.result.assignmentId, assignmentId);
      assert.equal(first.reply.result.assignmentGeneration, original.assignmentGeneration);
      const after = f.exported();
      const current = after.tasks.find(row => row.task.id === original.id).task;
      assert.equal(current.assignment.id, assignmentId);
      assert.equal(current.assignmentGeneration, original.assignmentGeneration);
      assert.equal(current.assignment.generation, original.assignment.generation);
      assert.deepEqual(current.assignment.holder, original.assignment.holder);
      assert.deepEqual(current.run, original.run);
      assert.deepEqual(current.runHistory, original.runHistory);
      assert.deepEqual(current.comments, original.comments);
      assert.equal(current.role, original.role);
      if (action === 'renew') {
        assert.equal(current.revision, original.revision);
        assert.equal(current.assignment.renewalNumber, original.assignment.renewalNumber + 1);
      } else {
        assert.equal(first.reply.result.continued, true);
        assert.deepEqual(current.assignment, original.assignment);
      }
      const committed = f.receipt(requestId);
      assert.ok(committed);
      const operation = action === 'join' ? 'claim' : 'renew';
      const digest = hash(canonicalJSON({ projectId: original.projectId, operation,
        targetId: original.id, actor: OWNER, expectedRevision: original.revision,
        assignmentId, assignmentGeneration: original.assignmentGeneration,
        ...(action === 'renew' ? { expectedRenewalNumber: original.assignment.renewalNumber } : {}),
        input: action === 'join' ? { continueExisting: true, selection: { kind: 'role-join-v1' } }
          : { progress: 'The same holder records progress.',
            evidence: 'fixture://imported-holder-cli/progress' },
      }));
      assert.equal(committed.digest, digest);
      assert.equal(committed.result.digest, digest);
      assert.equal(first.reply.digest, digest);
      assert.equal(committed.operation, operation);
      assert.equal(committed.result.actorId, OWNER.sessionUuid);
      assert.deepEqual(committed.result.target, { kind: 'task', id: original.id });
      assert.deepEqual(first.reply.result, committed.result.result);
      assert.equal(after.receipts.length, before.receipts.length + 1);
      for (const receipt of before.receipts) {
        assert.deepEqual(after.receipts.find(row => row.requestId === receipt.requestId), receipt);
      }
      assert.deepEqual(after.resources, before.resources);
      assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);

      const replay = f[action](requestId, flags);
      assert.equal(replay.status, 0, JSON.stringify(replay.reply));
      assert.equal(replay.reply.ok, true);
      assert.equal(replay.reply.replayed, true);
      assert.equal(replay.reply.requestId, requestId);
      assert.equal(replay.reply.digest, first.reply.digest);
      assert.equal(replay.reply.taskId, first.reply.taskId);
      assert.equal(replay.reply.revision, first.reply.revision);
      assert.equal(replay.reply.eventSeq, first.reply.eventSeq);
      assert.deepEqual(replay.reply.result, first.reply.result);
      assert.deepEqual(f.exported(), after, 'Exact replay performs no further authoritative mutation.');
      assert.deepEqual(f.receipt(requestId), committed);
      assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
    });
  }
}

for (const action of ['renew', 'join']) {
  test('ordinary CLI ' + action + ' retains native stale fences for an imported Unicode assignment', t => {
    const f = fixture(t, false, 'assignment-ø-' + 'ø'.repeat(140), { forRoleJoin: action === 'join' });
    const original = f.task;
    const cases = [
      { revision: original.revision + 1, code: 'REVISION_CONFLICT' },
      { assignment: 'other-native-assignment', code: 'STALE_ASSIGNMENT' },
      { generation: original.assignmentGeneration + 1, code: 'STALE_ASSIGNMENT' },
      ...(action === 'renew' ? [{ actor: FOREIGN, code: 'STALE_ASSIGNMENT' }] : []),
    ];
    for (const item of cases) {
      const before = f.exported(), requestId = randomUUID();
      const flags = ['--revision', String(item.revision ?? original.revision),
        '--assignment', item.assignment ?? original.assignment.id,
        '--generation', String(item.generation ?? original.assignmentGeneration)];
      const refused = f[action](requestId, flags, item.actor);
      assert.equal(refused.status, 1, JSON.stringify(refused.reply));
      assert.equal(refused.reply.error.code, item.code, JSON.stringify(refused.reply));
      assert.deepEqual(f.exported(), before, 'Native fence refusal preserves every authoritative record.');
      assert.equal(f.receipt(requestId), null);
      assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
    }
  });

  test('ordinary CLI ' + action + ' rejects blank and over-200-unit assignment fences', t => {
    const f = fixture(t, false, undefined, { forRoleJoin: action === 'join' }), original = f.task;
    for (const assignment of [' ', 'a'.repeat(201), 'ø'.repeat(199) + '🚀']) {
      const before = f.exported(), requestId = randomUUID();
      const refused = f[action](requestId, ['--revision', String(original.revision),
        '--assignment', assignment, '--generation', String(original.assignmentGeneration)]);
      assert.equal(refused.status, 1, JSON.stringify(refused.reply));
      assert.equal(refused.reply.error.code, 'ARGUMENT_INVALID', JSON.stringify(refused.reply));
      assert.deepEqual(f.exported(), before, 'Invalid assignment fences preserve every authoritative record.');
      assert.equal(f.receipt(requestId), null);
      assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
    }
  });
}
