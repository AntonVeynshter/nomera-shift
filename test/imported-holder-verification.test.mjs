import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initializeProject, loadProject } from '../src/profile-composition.mjs';
import { canonicalJSON } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { validateTaskVerification } from '../src/verification.mjs';

const BIN = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const OWNER = { sessionUuid: '83ea734c-a248-4dde-bd68-15a04d28bdb8', name: 'Imported verification holder', role: null };
const FOREIGN = { sessionUuid: 'a4ea5752-142c-43c1-817c-e5f60e963f6b', name: 'Other CLI holder', role: null };
const hash = value => createHash('sha256').update(value).digest('hex');

function fixture(t, uppercase, { manual = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-imported-holder-verification-')));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(path.join(projectRoot, 'artifacts'));
  const artifactFile = path.join(projectRoot, 'artifacts', 'proof.txt');
  const artifactBytes = Buffer.from('The actual imported holder verifies these artifact bytes.\n');
  fs.writeFileSync(artifactFile, artifactBytes);
  let profile = initializeProject(projectRoot, { id: 'imported-holder-verification-fixture', artifactRoots: ['artifacts'] });
  if (manual) {
    const configured = JSON.parse(fs.readFileSync(profile.profileFile));
    configured.acceptance.manualReviewerSessionIds = [FOREIGN.sessionUuid];
    fs.writeFileSync(profile.profileFile, JSON.stringify(configured));
    profile = loadProject(projectRoot);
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
      title: 'Verify the same imported holder', state: 'in_progress', priority: 2,
      role: null, resource: null, dependencies: [],
      acceptance: { criterion: manual ? { type: 'manual', description: 'The real artifact demonstrates the agreed result.' }
        : { type: 'sha256', artifact: 'artifacts/proof.txt', expectedSha256: createHash('sha256').update(artifactBytes).digest('hex') }, requiresAuthorAcceptance: false },
      source: 'fixture://imported-holder-verification/original', assignmentGeneration: 1,
      assignment: {
        id: 'imported-holder-assignment', generation: 1, renewalNumber: 3,
        holder: { ...OWNER, sessionUuid: uppercase ? OWNER.sessionUuid.toUpperCase() : OWNER.sessionUuid },
        claimedAt: new Date(now - 5000).toISOString(),
        // Ordinary child CLI calls use the real Store clock.
        expiresAt: new Date(now + 600000).toISOString(),
      },
      comments: [{ id: 'retained-comment', kind: 'note', text: 'Retained imported history.', actor: OWNER }],
      run: null, runHistory: [], blocker: null, nextAction: 'Verify the stored artifact.',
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
  const cli = (action, flags = [], actor = OWNER) => {
    assert.ok(Date.parse(task.assignment.expiresAt) > Date.now(),
      'The imported assignment must be live at the ordinary CLI clock.');
    const result = spawnSync(process.execPath, [BIN, '--project', projectRoot,
      '--agent-id', actor.sessionUuid, '--agent', actor.name,
      'task', action, task.id, ...flags], {
      cwd: projectRoot, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024,
    });
    assert.equal(result.error, undefined, result.stderr);
    assert.equal(result.signal, null, result.stderr);
    return { status: result.status, reply: JSON.parse(result.stdout) };
  };
  const record = reference => {
    assert.match(reference, /^verification:[0-9a-f-]{36}$/);
    const file = path.join(profile.privateRoot, 'verifications', reference.slice(13) + '.json');
    const bytes = fs.readFileSync(file);
    return { file, bytes, value: JSON.parse(bytes) };
  };
  return { task, profile, profileBytes, exported, receipt, cli, record, artifactFile, artifactBytes };
}

for (const uppercase of [false, true]) {
  test('ordinary CLI verifies and finishes an imported ' + (uppercase ? 'uppercase' : 'lowercase') + ' holder', t => {
    const f = fixture(t, uppercase), original = f.task;
    const sameFiles = () => {
      assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
      assert.deepEqual(fs.readFileSync(f.artifactFile), f.artifactBytes);
    };
    const refuse = (action, flags, actor, errorCode, requestId) => {
      const before = f.exported();
      const result = f.cli(action, flags, actor);
      assert.equal(result.status, 1, JSON.stringify(result.reply));
      assert.equal(result.reply.ok, false);
      assert.equal(result.reply.error.code, errorCode, JSON.stringify(result.reply));
      assert.deepEqual(f.exported(), before, 'Refusal leaves all tasks, events and receipts unchanged.');
      if (requestId) assert.equal(f.receipt(requestId), null);
      sameFiles();
    };
    assert.equal(original.assignment.holder.sessionUuid,
      uppercase ? OWNER.sessionUuid.toUpperCase() : OWNER.sessionUuid);
    refuse('verify', [], FOREIGN, 'NOT_CURRENT_HOLDER');
    assert.equal(fs.existsSync(path.join(f.profile.privateRoot, 'verifications')), false);

    const verify = current => {
      const before = f.exported(), result = f.cli('verify');
      assert.equal(result.status, 0, JSON.stringify(result.reply));
      assert.equal(result.reply.ok, true);
      assert.equal(result.reply.requestRecorded, false);
      assert.equal(result.reply.revision, current.revision);
      const saved = f.record(result.reply.verificationRef);
      assert.equal(saved.value.projectId, f.profile.projectId);
      assert.equal(saved.value.taskId, current.id);
      assert.equal(saved.value.taskRevision, current.revision);
      assert.equal(saved.value.assignmentId, current.assignment.id);
      assert.equal(saved.value.assignmentGeneration, current.assignment.generation);
      assert.equal(saved.value.actorSessionId, OWNER.sessionUuid);
      assert.equal(saved.value.expectedSha256, current.acceptance.criterion.expectedSha256);
      assert.equal(saved.value.artifact.sha256, current.acceptance.criterion.expectedSha256);
      assert.equal(saved.value.artifact.bytes, f.artifactBytes.length);
      assert.equal(saved.value.artifact.realPath, f.artifactFile);
      assert.deepEqual(f.exported(), before, 'Verification records evidence without changing task authority.');
      sameFiles();
      return saved;
    };
    const firstProof = verify(original);
    const commented = f.cli('comment', ['--request-id', randomUUID(),
      '--text', 'A later observed revision requires fresh verification.']);
    assert.equal(commented.status, 0, JSON.stringify(commented.reply));
    const beforeFinish = f.exported();
    const current = beforeFinish.tasks.find(row => row.task.id === original.id).task;
    assert.equal(current.revision, original.revision + 1);
    assert.deepEqual(current.assignment, original.assignment);
    const staleId = randomUUID();
    refuse('finish', ['--request-id', staleId, '--evidence', firstProof.value.ref],
      OWNER, 'VERIFICATION_STALE', staleId);
    assert.deepEqual(fs.readFileSync(firstProof.file), firstProof.bytes);

    const proof = verify(current);
    const fences = generation => ['--revision', String(current.revision),
      '--assignment', current.assignment.id, '--generation', String(generation)];
    const foreignId = randomUUID();
    refuse('finish', ['--request-id', foreignId, '--evidence', proof.value.ref,
      ...fences(current.assignment.generation)], FOREIGN, 'NOT_AUTHORIZED', foreignId);
    const wrongGenerationId = randomUUID();
    refuse('finish', ['--request-id', wrongGenerationId, '--evidence', proof.value.ref,
      ...fences(current.assignment.generation + 1)], OWNER, 'STALE_ASSIGNMENT', wrongGenerationId);

    const requestId = randomUUID();
    const flags = ['--request-id', requestId, '--evidence', proof.value.ref];
    const finished = f.cli('finish', flags);
    assert.equal(finished.status, 0, JSON.stringify(finished.reply));
    assert.equal(finished.reply.ok, true);
    assert.equal(finished.reply.result.state, 'completed');
    const after = f.exported(), completed = after.tasks.find(row => row.task.id === original.id).task;
    assert.equal(completed.revision, current.revision + 1);
    assert.equal(completed.state, 'completed');
    assert.deepEqual(completed.assignment, original.assignment);
    assert.equal(completed.assignmentGeneration, original.assignmentGeneration);
    assert.deepEqual(completed.comments, current.comments);
    assert.deepEqual(completed.run, current.run);
    assert.deepEqual(completed.runHistory, current.runHistory);
    assert.deepEqual(completed.acceptance, original.acceptance);
    assert.equal(completed.evidence, proof.value.ref);
    assert.equal(after.events.length, beforeFinish.events.length + 1);
    assert.deepEqual(after.events.slice(0, beforeFinish.events.length), beforeFinish.events);
    assert.equal(after.receipts.length, beforeFinish.receipts.length + 1);
    for (const receipt of beforeFinish.receipts) {
      assert.deepEqual(after.receipts.find(row => row.requestId === receipt.requestId), receipt);
    }
    assert.deepEqual(after.resources, beforeFinish.resources);
    assert.deepEqual(after.rolePolicy, beforeFinish.rolePolicy);
    const receipt = f.receipt(requestId);
    const digest = hash(canonicalJSON({ projectId: original.projectId, operation: 'finish',
      targetId: original.id, actor: OWNER, expectedRevision: current.revision,
      assignmentId: original.assignment.id, assignmentGeneration: original.assignment.generation,
      input: { verification: { ref: proof.value.ref } } }));
    assert.equal(receipt.digest, digest);
    assert.equal(receipt.result.actorId, OWNER.sessionUuid);
    assert.equal(receipt.result.operation, 'finish');
    assert.equal(receipt.result.revision, completed.revision);
    assert.equal(receipt.result.eventSeq, after.events.at(-1).seq);
    assert.deepEqual(receipt.result.target, { kind: 'task', id: completed.id });
    assert.deepEqual(receipt.result.result, { state: completed.state });
    assert.equal(finished.reply.digest, digest);
    assert.equal(finished.reply.revision, completed.revision);
    assert.equal(after.events.at(-1).action, 'technical_acceptance');

    const replay = f.cli('finish', flags);
    assert.equal(replay.status, 0, JSON.stringify(replay.reply));
    assert.equal(replay.reply.ok, true);
    assert.equal(replay.reply.eventSeq, finished.reply.eventSeq);
    assert.deepEqual(replay.reply, { ...finished.reply, replayed: true });
    assert.deepEqual(f.exported(), after, 'Exact finish replay adds no event or receipt.');
    assert.deepEqual(f.receipt(requestId), receipt);
    assert.deepEqual(fs.readFileSync(firstProof.file), firstProof.bytes);
    assert.deepEqual(fs.readFileSync(proof.file), proof.bytes);
    assert.equal(fs.readdirSync(path.dirname(proof.file)).length, 2);
    sameFiles();
  });
}

test('ordinary CLI consumes a real review with the imported uppercase holder binding unchanged', t => {
  const f = fixture(t, true, { manual: true });
  const reviewId = randomUUID();
  const reviewed = f.cli('review', ['--request-id', reviewId, '--decision', 'accepted',
    '--artifact', 'artifacts/proof.txt', '--reason', 'Inspected the actual fixture evidence.',
    '--revision', String(f.task.revision), '--assignment', f.task.assignment.id], FOREIGN);
  assert.equal(reviewed.status, 0, JSON.stringify(reviewed.reply));
  assert.equal(reviewed.reply.reviewRef, 'review:' + reviewId);
  const before = f.exported(), receipt = f.receipt(reviewId);
  const task = before.tasks.find(row => row.task.id === f.task.id).task;
  const event = before.events.find(row => row.seq === receipt.result.eventSeq);
  assert.equal(event.action, 'technical_review');
  assert.equal(event.details.requestId, reviewId);
  const record = event.details.technicalReview;
  assert.equal(receipt.result.operation, 'technical_review');
  assert.equal(receipt.result.result.reviewRef, record.ref);
  assert.equal(receipt.digest, record.requestDigest);
  assert.equal(receipt.result.revision, task.revision);
  assert.deepEqual(task.currentTechnicalReview, record);
  assert.equal(record.holderSessionUuid, OWNER.sessionUuid.toUpperCase());
  assert.equal(record.reviewer.sessionUuid, FOREIGN.sessionUuid);
  assert.equal(record.assignmentId, f.task.assignment.id);
  assert.equal(record.assignmentGeneration, f.task.assignment.generation);
  assert.deepEqual(task.assignment, f.task.assignment);
  const args = { task, actor: OWNER, verification: { ref: record.ref }, reviewRecord: record };
  assert.equal(validateTaskVerification(f.profile, args), true);
  assert.throws(() => validateTaskVerification(f.profile, {
    ...args, reviewRecord: { ...record, holderSessionUuid: OWNER.sessionUuid },
  }), { code: 'VERIFICATION_STALE' }, 'A stored review holder pin still requires exact bytes.');
  assert.throws(() => validateTaskVerification(f.profile, { ...args, actor: FOREIGN }),
    { code: 'NOT_CURRENT_HOLDER' });
  assert.deepEqual(f.exported(), before);

  const requestId = randomUUID(), flags = ['--request-id', requestId, '--evidence', record.ref];
  const finished = f.cli('finish', flags);
  assert.equal(finished.status, 0, JSON.stringify(finished.reply));
  assert.equal(finished.reply.result.state, 'completed');
  const after = f.exported(), current = after.tasks.find(row => row.task.id === f.task.id).task;
  assert.equal(current.state, 'completed');
  assert.equal(current.revision, finished.reply.revision);
  assert.deepEqual(current.assignment, f.task.assignment);
  assert.deepEqual(current.currentTechnicalReview, record);
  assert.equal(current.lastVerified.verification.ref, record.ref);
  assert.deepEqual(f.receipt(reviewId), receipt, 'The actual review receipt remains immutable.');
  assert.equal(after.events.length, before.events.length + 1);
  assert.deepEqual(after.events.slice(0, before.events.length), before.events);
  assert.equal(after.receipts.length, before.receipts.length + 1);
  for (const previous of before.receipts) {
    assert.deepEqual(after.receipts.find(row => row.requestId === previous.requestId), previous);
  }
  const replay = f.cli('finish', flags);
  assert.equal(replay.status, 0, JSON.stringify(replay.reply));
  assert.equal(replay.reply.eventSeq, finished.reply.eventSeq);
  assert.deepEqual(replay.reply, { ...finished.reply, replayed: true });
  assert.deepEqual(f.exported(), after);
  assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes);
  assert.deepEqual(fs.readFileSync(f.artifactFile), f.artifactBytes);
  assert.equal(fs.existsSync(path.join(f.profile.privateRoot, 'verifications')), false);
});
