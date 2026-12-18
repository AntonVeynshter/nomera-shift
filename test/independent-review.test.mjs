import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { assertManualCriterion, independentReviewPolicy, assertIndependentReviewer } from '../src/manual-review-policy.mjs';
import { beadsOptions } from './support/beads.mjs';

const AUTHOR = 'a1111111-1111-4111-8111-111111111111';
const OTHER_AUTHOR = 'b2222222-2222-4222-8222-222222222222';
const REVIEWER = 'c3333333-3333-4333-8333-333333333333';
const UNLISTED = 'd4444444-4444-4444-8444-444444444444';
const BODY = 'diff fixture A\n';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const revision = 'fixture-source-revision-a';
const authors = [AUTHOR.toUpperCase(), OTHER_AUTHOR];
const criterion = () => ({
  type: 'manual', description: 'Independently check the exact fixture change.',
  independentReview: { authors: [...authors], subject: { ref: 'artifacts/change.patch', sha256: sha(BODY), revision } },
});
const code = expected => error => error?.code === expected;

// Mutation acknowledgements identify the committed revision, not a task snapshot.
function taskAtReceipt(read, receipt) {
  assert.equal(receipt.target.kind, 'task');
  const task = read(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-independent-review-')));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    assert.equal(fs.existsSync(root), false);
  });
  const initialized = initializeProject(root, { id: 'independent-review-fixture', ...beadsOptions() });
  openStore({ dbPath: initialized.dbPath, projectId: initialized.projectId, initialize: true }).close();
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.artifactRoots = ['artifacts'];
  profile.acceptance.manualReviewerSessionIds = [AUTHOR, OTHER_AUTHOR, REVIEWER];
  fs.writeFileSync(profileFile, JSON.stringify(profile));
  fs.mkdirSync(path.join(root, 'artifacts'));
  fs.writeFileSync(path.join(root, 'artifacts/change.patch'), BODY);
  fs.writeFileSync(path.join(root, 'artifacts/review.md'), 'A separately written fixture review.\n');
  const call = async (args, actor = AUTHOR) => {
    const result = await runCLI([...args, '--project', root, '--agent-id', actor, '--agent', 'isolated-fixture'],
      { cwd: root, env: {} });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  const createFlags = (id = 'source-review') => ['task', 'create', '--id', id,
    '--title', 'Independent source fixture', '--acceptance', criterion().description,
    '--review-subject', 'artifacts/change.patch', '--review-sha256', sha(BODY),
    '--review-revision', revision, '--review-authors', authors.join(','), '--request-id', id + '-create'];
  const create = async id => {
    const created = await call(createFlags(id));
    assert.equal(created.ok, true, JSON.stringify(created));
    const claimed = await call(['task', 'claim', id, '--request-id', id + '-claim']);
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    return taskAtReceipt(readFull, claimed);
  };
  const readFull = id => {
    const store = openStore({ dbPath: path.join(root, '.nomera-shift', 'coordination.sqlite'), projectId: profile.projectId,
      ...beadsOptions(), initialize: false });
    try { return store.getTask(id); } finally { store.close(); }
  };
  const reviewArgs = (id, requestId) => ['task', 'review', id, '--decision', 'accepted',
    '--artifact', 'artifacts/review.md', '--reason', 'Checked the declared revision and exact fixture diff.',
    '--request-id', requestId];
  return { root, call, create, createFlags, readFull, reviewArgs };
}

test('task-local independence is strict, case-normalized for comparison and preserves agreed bytes', () => {
  const original = criterion();
  assert.equal(assertManualCriterion(original), original);
  assert.deepEqual(independentReviewPolicy(original).authors, [AUTHOR, OTHER_AUTHOR]);
  assert.throws(() => assertIndependentReviewer(original, AUTHOR), code('REVIEW_AUTHOR_CONFLICT'));
  assert.throws(() => assertIndependentReviewer(original, OTHER_AUTHOR.toUpperCase()), code('REVIEW_AUTHOR_CONFLICT'));
  assert.equal(assertIndependentReviewer(original, REVIEWER).subject.revision, revision);
  assert.deepEqual(original, criterion());
  const invalid = [
    null, {}, { authors: [], subject: original.independentReview.subject },
    { authors: [AUTHOR, AUTHOR.toUpperCase()], subject: original.independentReview.subject },
    { authors: ['not-a-uuid'], subject: original.independentReview.subject },
    { ...original.independentReview, extra: true },
    { ...original.independentReview, subject: { ...original.independentReview.subject, revision: ' ' } },
    { ...original.independentReview, subject: { ...original.independentReview.subject, sha256: 'a'.repeat(63) } },
    { ...original.independentReview, subject: { ...original.independentReview.subject, extra: true } },
  ];
  for (const independentReview of invalid) {
    assert.throws(() => assertManualCriterion({ ...original, independentReview }), code('INVALID_INDEPENDENT_REVIEW'));
  }
  assert.equal(assertIndependentReviewer({ type: 'manual', description: 'Legacy manual.' }, AUTHOR), null);
});

test('CLI creates a bound subject, refuses all admitted authors and still requires explicit reviewer admission', async t => {
  const f = fixture(t), task = await f.create('source-review');
  const before = f.readFull(task.id);
  for (const actor of [AUTHOR, OTHER_AUTHOR.toUpperCase()]) {
    const refused = await f.call(f.reviewArgs(task.id, 'author-refused-' + actor.slice(0,8)), actor);
    assert.equal(refused.error?.code, 'REVIEW_AUTHOR_CONFLICT', JSON.stringify(refused));
    assert.deepEqual(f.readFull(task.id), before);
  }
  const unlisted = await f.call(f.reviewArgs(task.id, 'unlisted-refused'), UNLISTED);
  assert.equal(unlisted.error?.code, 'NOT_AUTHORIZED', JSON.stringify(unlisted));
  const accepted = await f.call(f.reviewArgs(task.id, 'independent-accepted'), REVIEWER);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const current = f.readFull(task.id), record = current.currentTechnicalReview;
  assert.deepEqual(current.acceptance.criterion, criterion());
  assert.equal(record.reviewer.sessionUuid, REVIEWER);
  assert.equal(record.subject.ref, 'artifacts/change.patch');
  assert.equal(record.subject.revision, revision);
  assert.equal(record.subject.sha256, sha(BODY));
  assert.equal(record.subject.bytes, Buffer.byteLength(BODY));
  assert.notEqual(record.artifact.sha256, record.subject.sha256);
  assert.equal(record.criterionSha256, sha(canonicalJSON(criterion())));
});

test('lost-reply review replay remains historical while fresh finish rehashes the exact subject', async t => {
  const f = fixture(t), task = await f.create('replay-review');
  const args = [...f.reviewArgs(task.id, 'review-once'), '--revision', String(task.revision)];
  const accepted = await f.call(args, REVIEWER);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  fs.writeFileSync(path.join(f.root, 'artifacts/change.patch'), 'diff fixture B\n');
  const replay = await f.call(args, REVIEWER);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.reviewRef, accepted.reviewRef);
  assert.equal(replay.revision, accepted.revision);
  assert.equal(replay.eventSeq, accepted.eventSeq);
  const refused = await f.call(['task', 'finish', task.id, '--evidence', accepted.reviewRef, '--request-id', 'changed-finish']);
  assert.equal(refused.error?.code, 'ARTIFACT_HASH_MISMATCH', JSON.stringify(refused));
  assert.equal(f.readFull(task.id).state, 'in_progress');
  fs.writeFileSync(path.join(f.root, 'artifacts/change.patch'), BODY);
  const finished = await f.call(['task', 'finish', task.id, '--evidence', accepted.reviewRef, '--request-id', 'exact-finish']);
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(taskAtReceipt(f.readFull, finished).state, 'completed');
});

test('transfer cannot turn a recorded source author into an independent reviewer', async t => {
  const f = fixture(t), task = await f.create('transfer-review');
  const transferred = await f.call(['task', 'transfer', task.id, '--to-agent-id', REVIEWER,
    '--to-agent', 'fixture-successor', '--reason', 'Continue the same subject.', '--request-id', 'transfer-once']);
  assert.equal(transferred.ok, true, JSON.stringify(transferred));
  const author = await f.call(f.reviewArgs(task.id, 'past-author-refused'), AUTHOR);
  assert.equal(author.error?.code, 'REVIEW_AUTHOR_CONFLICT', JSON.stringify(author));
  const independent = await f.call(f.reviewArgs(task.id, 'non-author-holder-review'), REVIEWER);
  assert.equal(independent.ok, true, JSON.stringify(independent));
  const finished = await f.call(['task', 'finish', task.id, '--evidence', independent.reviewRef,
    '--request-id', 'successor-finish'], REVIEWER);
  assert.equal(finished.ok, true, JSON.stringify(finished));
});

test('new CLI criteria reject partial or conflicting input and keep subject paths confined', async t => {
  const f = fixture(t);
  const partial = await f.call(['task', 'create', '--id', 'partial', '--title', 'Invalid',
    '--acceptance', 'No partial policy.', '--review-subject', 'artifacts/change.patch', '--request-id', 'partial-create']);
  assert.equal(partial.error?.code, 'ARGUMENT_MISSING', JSON.stringify(partial));
  const mixed = await f.call([...f.createFlags('mixed'), '--artifact', 'artifacts/review.md', '--sha256', sha('irrelevant')]);
  assert.equal(mixed.error?.code, 'INVALID_INDEPENDENT_REVIEW', JSON.stringify(mixed));
  const outside = f.createFlags('outside');
  outside[outside.indexOf('--review-subject') + 1] = '../outside.patch';
  const denied = await f.call(outside);
  assert.equal(denied.error?.code, 'ARTIFACT_OUTSIDE_ROOTS', JSON.stringify(denied));
  const list = await f.call(['task', 'list']);
  assert.equal(list.total, 0, JSON.stringify(list));
  await f.create('later-valid');
});

test('store enforces authors and trusted subject pins even with permissive generic policy and verifier', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-independent-store-'));
  const actor = id => ({ sessionUuid: id, name: 'isolated-store-fixture' });
  const context = (id, task) => ({ requestId: randomUUID(), actor: actor(id),
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  let inspections = 0;
  const artifact = { ref: 'note', realPath: path.join(root, 'note'), sha256: sha('note'), bytes: 4 };
  const subject = { ref: 'artifacts/change.patch', realPath: path.join(root, 'change.patch'),
    sha256: sha(BODY), bytes: Buffer.byteLength(BODY), revision };
  let inspected = { ...artifact };
  const store = openStore({ dbPath: path.join(root, 'beads'), projectId: 'independent-store-fixture', initialize: true,
    ...beadsOptions(), authorize: () => true, verifyEvidence: () => true,
    inspectReviewEvidence: () => { inspections++; return inspected; } });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const fresh = receipt => taskAtReceipt(id => store.getTask(id), receipt);
  const created = fresh(store.createTask({ title: 'Bound fixture', acceptance: { criterion: criterion() } }, context(AUTHOR)));
  const task = fresh(store.claimTask(created.id, {}, context(AUTHOR, created)));
  const input = { decision: 'accepted', artifactRef: 'note', rationale: 'Checked fixture.' };
  assert.throws(() => store.reviewTask(task.id, input, context(AUTHOR, task)), code('REVIEW_AUTHOR_CONFLICT'));
  assert.equal(inspections, 0);
  assert.throws(() => store.reviewTask(task.id, input, context(REVIEWER, task)), code('REVIEW_SUBJECT_MISMATCH'));
  inspected = { ...artifact, subject: { ...subject, revision: 'different-revision' } };
  assert.throws(() => store.reviewTask(task.id, input, context(REVIEWER, task)), code('REVIEW_SUBJECT_MISMATCH'));
  assert.deepEqual(store.getTask(task.id), task);
  inspected = { ...artifact, subject };
  const reviewed = fresh(store.reviewTask(task.id, input, context(REVIEWER, task)));
  assert.deepEqual(reviewed.currentTechnicalReview.subject, subject);
  assert.equal(fresh(store.finishTask(task.id, { verification: { ref: reviewed.currentTechnicalReview.ref } },
    context(AUTHOR, reviewed))).state, 'completed');
});

test('dedicated create help exposes the complete independent-review contract without opening a project', async () => {
  const call = await runCLI(['task', 'create', '--help', '--project', path.join(os.tmpdir(), randomUUID())], { env: {} });
  const result = JSON.parse(call.output);
  assert.equal(result.kind, 'task-create-help');
  assert.equal(call.exitCode, 0);
  assert.ok(Buffer.byteLength(call.output) <= 2048);
  for (const option of ['--review-subject', '--review-sha256', '--review-revision', '--review-authors']) {
    assert.ok(call.output.includes(option));
  }
  const global = await runCLI(['--help'], { env: {} });
  assert.ok(Buffer.byteLength(global.output) <= 2048);
  assert.ok(global.output.includes('task create --help'));
});


test('independent finish requires an permanent technical review before a permissive verifier; legacy finish stays available', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-independent-finish-'));
  const actor = id => ({ sessionUuid: id, name: 'isolated-finish-fixture' });
  const context = (id, task) => ({ requestId: randomUUID(), actor: actor(id),
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  let verifierCalls = 0;
  const artifact = { ref: 'note', realPath: path.join(root, 'note'), sha256: sha('note'), bytes: 4 };
  const subject = { ref: 'artifacts/change.patch', realPath: path.join(root, 'change.patch'),
    sha256: sha(BODY), bytes: Buffer.byteLength(BODY), revision };
  const store = openStore({ dbPath: path.join(root, 'beads'), projectId: 'independent-finish-fixture', initialize: true,
    ...beadsOptions(), authorize: () => true,
    verifyEvidence: () => { verifierCalls++; return true; },
    inspectReviewEvidence: () => ({ ...artifact, subject }) });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const fresh = receipt => taskAtReceipt(id => store.getTask(id), receipt);
  const createClaim = acceptance => {
    const created = fresh(store.createTask({ title: 'Finish fixture', acceptance }, context(AUTHOR)));
    return fresh(store.claimTask(created.id, {}, context(AUTHOR, created)));
  };
  const task = createClaim({ criterion: criterion() });
  for (const verification of [{ ref: 'legacy-trusted-evidence' }, undefined,
    { evidence: 'legacy-trusted-evidence' }, { ref: 'review:missing-receipt' }]) {
    assert.throws(() => store.finishTask(task.id, verification === undefined ? {} : { verification }, context(AUTHOR, task)),
      code('VERIFICATION_RECORD_INVALID'));
    assert.deepEqual(store.getTask(task.id), task);
    assert.equal(verifierCalls, 0);
  }
  const reviewed = fresh(store.reviewTask(task.id, { decision: 'accepted', artifactRef: 'note',
    rationale: 'Checked the exact pinned fixture.' }, context(REVIEWER, task)));
  assert.equal(fresh(store.finishTask(task.id, { verification: { ref: reviewed.currentTechnicalReview.ref } },
    context(AUTHOR, reviewed))).state, 'completed');
  assert.equal(verifierCalls, 1);
  const legacy = createClaim({ criterion: 'Existing ordinary manual criterion.' });
  assert.equal(fresh(store.finishTask(legacy.id, { verification: { ref: 'legacy-trusted-evidence' } },
    context(AUTHOR, legacy))).state, 'completed');
  assert.equal(verifierCalls, 2);
});
