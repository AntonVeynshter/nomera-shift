import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { loadProject } from '../src/profile-composition.mjs';
import { getDeploymentBinding } from '../src/deployment.mjs';
import { createDeploymentCriterion, validateTaskVerification, verifyTaskCriterion } from '../src/verification.mjs';
import { runCLI } from '../src/cli.mjs';
import { openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { beadsOptions } from './support/beads.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const actor = () => ({ sessionUuid: randomUUID(), name: 'Deployment verifier' });
const code = expected => error => error?.code === expected;

function fixture(t, { native = false, controlledClock = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-deployment-acceptance-')));
  const f = { root, safeToRemove: true };
  t.after(() => {
    if (f.safeToRemove) fs.rmSync(root, { recursive: true, force: true });
    else {
      fs.writeFileSync(path.join(root, 'release.txt'), 'Release own failed fixture during cleanup');
      t.diagnostic('Unresolved own operation evidence retained: ' + root);
    }
  });
  for (const dir of ['.nomera-shift', 'installed', 'source']) fs.mkdirSync(path.join(root, dir));
  const content = { 'game.txt': 'Selected game bytes\n', 'engine.txt': 'Selected engine bytes\n' };
  const rows = Object.entries(content).map(([file, value]) => ({
    path: file, bytes: Buffer.byteLength(value), sha256: sha(value),
    alternate: file, size: Buffer.byteLength(value), digest: sha(value), source: 'resources/app/' + file,
  }));
  const writeInstalled = (directory = 'installed') => {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
    for (const [file, value] of Object.entries(content)) fs.writeFileSync(path.join(root, directory, file), value);
  };
  writeInstalled(); writeInstalled('source');
  const manifest = { files: rows, subset: [rows[0]], release: 'r1' };
  const manifestBytes = JSON.stringify(manifest);
  fs.writeFileSync(path.join(root, 'manifest.json'), manifestBytes);
  fs.writeFileSync(path.join(root, 'manifest-copy.json'), manifestBytes);
  const config = {
    schemaVersion: 1, projectId: 'acceptance-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    deployments: { game: { root: 'installed', sourceRoot: 'source',
      manifest: { path: 'manifest.json', sha256: sha(manifestBytes), versions: { game: '/release' } } } },
  };
  const save = () => fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(config));
  save();
  const profile = loadProject(root, { });
  let now = Date.now();
  const storage = () => ({ dbPath: profile.dbPath, projectId: profile.projectId,
    ...(controlledClock ? { now: () => now } : {}) });
  if (native) openStore({ ...storage(), initialize: true }).close();
  const who = actor(), successor = actor();
  const criterion = () => createDeploymentCriterion(profile, 'game', 'Every agreed installed file matches.');
  const task = () => ({
    id: 'vt-fixture', projectId: profile.projectId, revision: 3,
    acceptance: { criterion: criterion(), requiresAuthorAcceptance: false },
    assignment: { id: 'assignment-one', generation: 1, holder: who },
  });
  const calls = [];
  const call = async (args, person = who) => {
    calls.length = 0;
    const result = await runCLI([...args, '--project', root], {
      cwd: root, env: { NOMERA_SHIFT_SESSION_ID: person.sessionUuid, NOMERA_SHIFT_AGENT: person.name },
      openStore(options) {
        const store = openStore({ ...options, ...(controlledClock ? { now: () => now } : {}) });
        return { ...store, ...Object.fromEntries(['getTask', 'getRoleContext', 'createTask'].map(method =>
          [method, (...values) => { calls.push(method); return store[method](...values); }])) };
      },
    });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  const createArgs = (overrides = {}) => {
    const flags = { title: 'Install agreed package', acceptance: 'Every agreed installed file matches.', deployment: 'game', ...overrides };
    return ['task', 'create', ...Object.entries(flags).flatMap(([key, value]) => value === true ? ['--' + key] : ['--' + key, value])];
  };
  const withStore = fn => {
    const store = openStore({ ...storage(), ...beadsOptions(), authorize: () => true });
    try { return fn(store); } finally { store.close(); }
  };
  const readTask = id => withStore(store => store.getTask(id));
  const sqliteFixtureCall = (operation, input, readOnly = false) => {
    const client = createSqliteClient({ ...storage(), readOnly });
    try {
      const result = client.call(operation, input);
      assert.equal(result.error ?? null, null);
      return result;
    } finally { client.close(); }
  };
  return Object.assign(f, { profile, config, content, rows, manifest, save, writeInstalled,
    who, successor, criterion, task, call, createArgs, readTask, withStore, calls,
    legacyCreateEvent(seq) {
      const db = new DatabaseSync(profile.dbPath);
      try {
        const event = JSON.parse(db.prepare('SELECT json FROM events WHERE seq = ?').get(seq).json);
        // Exact pre-pin create-event details; keep all original event/fingerprint coordinates.
        const oldFields = ['requestId', 'stateBefore', 'stateAfter', 'assignmentBefore', 'assignmentAfter'];
        event.details = Object.fromEntries(oldFields.map(key => {
          assert.equal(Object.hasOwn(event.details, key), true);
          return [key, event.details[key]];
        }));
        db.prepare('UPDATE events SET json = ? WHERE seq = ?').run(JSON.stringify(event), seq);
      } finally { db.close(); }
    },
    snapshot: () => sqliteFixtureCall('export', undefined, true),
    expire() {
      assert.equal(controlledClock, true);
      now += 86400001;
      sqliteFixtureCall('cleanupReceipts', { maxBatches: 4 });
    } });
}

test('criterion is agreed before installation and permits an ordinary target directory replacement', t => {
  const f = fixture(t);
  fs.rmSync(path.join(f.root, 'installed'), { recursive: true });
  const task = f.task();
  assert.equal(task.acceptance.criterion.expectedBinding.targetRoot, path.join(f.root, 'installed'));
  assert.equal(fs.existsSync(path.join(f.root, 'installed')), false);
  f.writeInstalled();
  const record = verifyTaskCriterion(f.profile, task, f.who);
  fs.renameSync(path.join(f.root, 'installed'), path.join(f.root, 'old-installed'));
  f.writeInstalled();
  assert.equal(validateTaskVerification(f.profile, { task, actor: f.who, verification: { ref: record.ref } }), true);
});

test('recorded manifest proof is bounded and finish rechecks actual installed bytes', t => {
  const f = fixture(t), task = f.task();
  const record = verifyTaskCriterion(f.profile, task, f.who);
  assert.equal(record.kind, 'technical-deployment-manifest');
  assert.equal(record.deployment.files, 2);
  assert.equal(record.deployment.coverage, 'manifest-files-only');
  assert.equal(record.deployment.extraFilesChecked, false);
  assert.equal(record.deployment.runtimeObserved, false);
  assert.equal(record.deployment.atomicSnapshot, false);
  assert.ok(fs.statSync(path.join(f.root, '.nomera-shift', 'verifications', record.id + '.json')).size < 65536);
  const validate = () => validateTaskVerification(f.profile, { task, actor: f.who, verification: { ref: record.ref } });
  assert.equal(validate(), true);
  fs.writeFileSync(path.join(f.root, 'installed', 'game.txt'), 'wrong');
  assert.throws(validate, code('DEPLOYMENT_FILES_MISMATCH'));
  f.writeInstalled();
  fs.unlinkSync(path.join(f.root, 'installed', 'engine.txt'));
  assert.throws(() => verifyTaskCriterion(f.profile, task, f.who), code('DEPLOYMENT_FILES_MISMATCH'));
});

test('target, manifest path, selectors, field aliases and manifest pin cannot silently rebind a task', t => {
  const f = fixture(t), task = f.task();
  const original = structuredClone(f.config.deployments.game);
  const mutations = [
    value => { value.root = 'source'; },
    value => { value.manifest.path = 'manifest-copy.json'; },
    value => { value.manifest.rowsPointer = '/subset'; },
    value => { value.manifest.pathKey = 'alternate'; },
    value => { value.manifest.bytesKey = 'size'; },
    value => { value.manifest.sha256Key = 'digest'; },
    value => { value.manifest.pathKey = 'source'; value.manifest.stripPrefix = 'resources/app/'; },
  ];
  for (const mutate of mutations) {
    f.config.deployments.game = structuredClone(original);
    mutate(f.config.deployments.game); f.save();
    assert.throws(() => verifyTaskCriterion(f.profile, task, f.who), code('DEPLOYMENT_BINDING_MISMATCH'));
  }
  f.config.deployments.game = original;
  const changed = JSON.stringify({ ...f.manifest, release: 'r2' });
  fs.writeFileSync(path.join(f.root, 'manifest.json'), changed);
  f.config.deployments.game.manifest.sha256 = sha(changed); f.save();
  assert.throws(() => verifyTaskCriterion(f.profile, task, f.who), code('DEPLOYMENT_BINDING_MISMATCH'));
});

test('normalized equivalent paths and unrelated profile fields do not invalidate agreed installation evidence', t => {
  const f = fixture(t), task = f.task();
  Object.assign(f.config.deployments.game.manifest, {
    path: './manifest.json', rowsPointer: '/files', pathKey: 'path', bytesKey: 'bytes', sha256Key: 'sha256', stripPrefix: '',
  });
  f.config.deployments.game.root = path.join('installed', '..', 'installed');
  f.config.deployments.game.sourceRoot = 'not-needed-for-installed-verification';
  f.config.notes = { changed: 'Unrelated local project note' }; f.save();
  const record = verifyTaskCriterion(f.profile, task, f.who);
  assert.equal(validateTaskVerification(f.profile, { task, actor: f.who, verification: { ref: record.ref } }), true);
});

test('verification refuses a concurrent relevant profile change before writing success', t => {
  const f = fixture(t), task = f.task();
  const read = fs.readSync;
  let changed = false;
  fs.readSync = function (...args) {
    const count = read.apply(this, args);
    if (!changed && args[1]?.length === 1024 * 1024 && count > 0) {
      changed = true; f.config.deployments.game.root = 'source'; f.save();
    }
    return count;
  };
  try { assert.throws(() => verifyTaskCriterion(f.profile, task, f.who), code('DEPLOYMENT_BINDING_MISMATCH')); }
  finally { fs.readSync = read; }
  assert.equal(changed, true);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'verifications')), false);
});

test('manifest evidence binds holder, revision, generation and criterion; empty selection cannot create a criterion', t => {
  const f = fixture(t), task = f.task();
  const record = verifyTaskCriterion(f.profile, task, f.who);
  const validate = value => validateTaskVerification(f.profile, { task: value, actor: f.who, verification: { ref: record.ref } });
  assert.throws(() => verifyTaskCriterion(f.profile, task, f.successor), code('NOT_CURRENT_HOLDER'));
  assert.throws(() => validate({ ...task, revision: 4 }), code('VERIFICATION_STALE'));
  assert.throws(() => validate({ ...task, assignment: { ...task.assignment, generation: 2 } }), code('VERIFICATION_STALE'));
  assert.throws(() => validate({ ...task, acceptance: { criterion: { ...task.acceptance.criterion, description: 'Different criterion' } } }), code('VERIFICATION_STALE'));
  const empty = JSON.stringify({ files: [] });
  fs.writeFileSync(path.join(f.root, 'manifest.json'), empty);
  f.config.deployments.game.manifest.sha256 = sha(empty); f.save();
  assert.throws(f.criterion, code('DEPLOYMENT_MANIFEST_INVALID'));
});

test('criterion dispatcher preserves SHA256 verification and rejects invented proof kind', t => {
  const f = fixture(t), task = f.task();
  task.acceptance.criterion = { type: 'sha256', artifact: 'installed/game.txt', expectedSha256: sha(f.content['game.txt']) };
  const record = verifyTaskCriterion(f.profile, task, f.who);
  assert.equal(record.kind, 'technical-sha256');
  assert.equal(validateTaskVerification(f.profile, { task, actor: f.who, verification: { ref: record.ref } }), true);
  const manifestTask = f.task(), manifestRecord = verifyTaskCriterion(f.profile, manifestTask, f.who);
  const file = path.join(f.root, '.nomera-shift', 'verifications', manifestRecord.id + '.json');
  fs.writeFileSync(file, JSON.stringify({ ...manifestRecord, kind: 'claimed-success' }));
  assert.throws(() => validateTaskVerification(f.profile, { task: manifestTask, actor: f.who, verification: { ref: manifestRecord.ref } }), code('VERIFICATION_STALE'));
});

test('manifest regular-file to FIFO replacement never blocks the verifier', { skip: process.platform === 'win32' }, t => {
  const f = fixture(t), manifest = path.join(f.root, 'manifest.json');
  const open = fs.openSync;
  let replaced = false;
  fs.openSync = function (file, ...args) {
    if (!replaced && file === manifest) {
      replaced = true;
      fs.renameSync(manifest, manifest + '.saved');
      const result = spawnSync('mkfifo', [manifest], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    }
    return open.call(this, file, ...args);
  };
  try { assert.throws(() => getDeploymentBinding(f.profile, 'game'), code('DEPLOYMENT_CHANGED')); }
  finally { fs.openSync = open; }
  assert.equal(replaced, true);
});

test('native: CLI manifest criterion uses real SQLite and keeps open questions and author acceptance', async t => {
  const f = fixture(t, { native: true });
  const created = await f.call(f.createArgs());
  assert.equal(created.ok, true, JSON.stringify(created));
  const id = created.target.id;
  assert.equal(f.readTask(id).acceptance.criterion.type, 'deployment-manifest');
  await f.call(['task', 'claim', id]);
  const question = await f.call(['task', 'comment', id, '--text', 'Which package was agreed?', '--question']);
  const questionId = question.result.commentId;
  assert.equal(f.readTask(id).comments.find(comment => comment.id === questionId)?.kind, 'question');
  const proof = await f.call(['task', 'verify', id]);
  assert.equal(proof.verificationKind, 'technical-deployment-manifest');
  assert.equal(proof.coverage, 'manifest-files-only');
  assert.equal(proof.files, 2);
  assert.equal(proof.sha256, undefined);
  const blocked = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef]);
  assert.equal(blocked.error.code, 'OPEN_QUESTIONS');
  await f.call(['task', 'question-resolve', id, questionId, '--text', 'The pinned task manifest.']);
  const fresh = await f.call(['task', 'verify', id]);
  const finished = await f.call(['task', 'finish', id, '--evidence', fresh.verificationRef]);
  assert.equal(finished.result.state, 'completed', JSON.stringify(finished));
  const authorTask = await f.call(f.createArgs({ title: 'Owner decides appearance', 'requires-author-acceptance': true }));
  await f.call(['task', 'claim', authorTask.target.id]);
  const authorProof = await f.call(['task', 'verify', authorTask.target.id]);
  const waiting = await f.call(['task', 'finish', authorTask.target.id, '--evidence', authorProof.verificationRef]);
  assert.equal(waiting.result.state, 'awaiting_author');
  assert.equal(f.readTask(authorTask.target.id).authorAcceptance, null);
});

test('native: lost create reply retains original pins after mapping deletion and canonical input detects changed intent', async t => {
  const f = fixture(t, { native: true, controlledClock: true }), requestId = randomUUID();
  const args = f.createArgs({ 'request-id': requestId });
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  const id = first.target.id, original = f.readTask(id).acceptance.criterion;
  const receipt = f.withStore(store => store.getRequest(requestId).result);
  assert.equal(Object.hasOwn(first, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  delete f.config.deployments; f.save();
  fs.unlinkSync(path.join(f.root, 'manifest.json'));
  fs.unlinkSync(path.join(f.root, 'manifest-copy.json'));
  const before = f.snapshot(), replay = await f.call(args);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.target.id, id);
  assert.equal(replay.digest, receipt.digest);
  assert.deepEqual(f.readTask(id).acceptance.criterion, original);
  assert.equal(f.calls.includes('getTask') || f.calls.includes('getRoleContext'), false);
  assert.deepEqual(f.snapshot(), before);

  const changes = [{ deployment: 'other' }, { title: 'Different title' }, { acceptance: 'Different acceptance' },
    { resource: 'another-writer' }, { 'requires-author-acceptance': true }, { id: id },
    { priority: '1' }, { role: 'another-role' }, { source: 'different-source' },
    { next: 'different-next-action' }, { 'depends-on': 'other-task' }];
  const refuseChanged = async () => {
    const snapshot = f.snapshot();
    for (const change of changes) {
      const refused = await f.call(f.createArgs({ 'request-id': requestId, ...change }));
      assert.equal(refused.error.code, 'REQUEST_ID_CONFLICT', JSON.stringify(refused));
      assert.equal(f.calls.includes('createTask'), false);
      assert.equal(f.calls.includes('getTask') || f.calls.includes('getRoleContext'), false);
      assert.deepEqual(f.snapshot(), snapshot);
    }
    for (const person of [f.successor, { ...f.who, name: f.who.name + ' changed' }]) {
      const changedActor = await f.call(args, person);
      assert.equal(changedActor.error.code, 'REQUEST_ID_CONFLICT', JSON.stringify(changedActor));
      assert.equal(f.calls.includes('createTask'), false);
      assert.deepEqual(f.snapshot(), snapshot);
    }
  };
  await refuseChanged();
  f.withStore(store => {
    const current = store.getTask(id);
    store.editTask(id, { criterion: { type: 'manual', description: 'A later criterion edit.' },
      reason: 'The original create event must survive a later edit.' }, {
      actor: f.who, requestId: randomUUID(), expectedRevision: current.revision,
      assignmentId: null, assignmentGeneration: current.assignmentGeneration,
    });
  });
  const current = f.readTask(id), edited = f.snapshot(), repeated = await f.call(args);
  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  assert.equal(repeated.replayed, true);
  assert.equal(repeated.digest, receipt.digest);
  assert.equal(repeated.revision, receipt.revision);
  assert.deepEqual(repeated.result, receipt.result);
  assert.equal(f.calls.includes('getTask') || f.calls.includes('getRoleContext'), false);
  assert.deepEqual(f.snapshot(), edited);
  assert.deepEqual(f.readTask(id), current);

  f.expire();
  assert.equal(f.withStore(store => store.getRequestEvidence(requestId).receipt), null);
  const expired = f.snapshot(), aged = await f.call(args);
  assert.equal(aged.error.code, 'ALREADY_COMMITTED', JSON.stringify(aged));
  assert.equal(aged.error.details.committed.digest, receipt.digest);
  assert.equal(aged.error.details.committed.eventSeq, receipt.eventSeq);
  assert.equal(aged.error.details.currentRevision, current.revision);
  assert.equal(f.calls.includes('createTask'), false);
  assert.equal(f.calls.includes('getTask') || f.calls.includes('getRoleContext'), false);
  assert.deepEqual(f.snapshot(), expired);
  await refuseChanged();

  const newRequest = await f.call(f.createArgs({ 'request-id': randomUUID() }));
  assert.equal(newRequest.error.code, 'DEPLOYMENT_NOT_CONFIGURED');
  const ambiguous = await f.call(f.createArgs({ artifact: 'installed/game.txt', sha256: sha(f.content['game.txt']) }));
  assert.equal(ambiguous.error.code, 'DEPLOYMENT_CRITERION_INVALID');
  const empty = await f.call(['task', 'create', '--title', 'Empty deployment', '--acceptance', 'Agreed', '--deployment=']);
  assert.equal(empty.error.code, 'ARGUMENT_MISSING');
});

test('native: byte drift and assignment transfer cannot finish with an earlier manifest proof', async t => {
  const f = fixture(t, { native: true }), created = await f.call(f.createArgs());
  const id = created.target.id;
  await f.call(['task', 'claim', id]);
  let proof = await f.call(['task', 'verify', id]);
  fs.writeFileSync(path.join(f.root, 'installed', 'engine.txt'), 'changed after verify');
  const drift = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef]);
  assert.equal(drift.error.code, 'DEPLOYMENT_FILES_MISMATCH');
  assert.equal(f.readTask(id).state, 'in_progress');
  f.writeInstalled();
  await f.call(['task', 'comment', id, '--text', 'Revision advances before finish']);
  const stale = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef]);
  assert.equal(stale.error.code, 'VERIFICATION_STALE');
  proof = await f.call(['task', 'verify', id]);
  await f.call(['task', 'transfer', id, '--to-agent-id', f.successor.sessionUuid, '--to-agent', f.successor.name, '--reason', 'Own fixture handoff']);
  const former = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef]);
  assert.equal(former.error.code, 'NOT_AUTHORIZED');
  const transferred = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef], f.successor);
  assert.equal(transferred.error.code, 'VERIFICATION_STALE');
  const current = await f.call(['task', 'verify', id], f.successor);
  const finished = await f.call(['task', 'finish', id, '--evidence', current.verificationRef], f.successor);
  assert.equal(finished.result.state, 'completed');
});

for (const mode of ['success', 'wrong-files', 'failed-exit']) {
  test('native lifecycle: dynamic receipt with ' + mode + ' keeps independent manifest and run gates', { timeout: 90000 }, async t => {
    const f = fixture(t, { native: true });
    fs.rmSync(path.join(f.root, 'installed'), { recursive: true });
    const payload = `import fs from 'node:fs';
import path from 'node:path';
const root = process.argv[2], mode = process.argv[3];
fs.mkdirSync(path.join(root, 'installed'));
const content = ${JSON.stringify(f.content)};
for (const [file, value] of Object.entries(content)) fs.writeFileSync(path.join(root, 'installed', file), mode === 'wrong-files' ? 'wrong' : value);
fs.appendFileSync(path.join(root, 'entries.jsonl'), JSON.stringify({ pid: process.pid }) + '\\n');
const releaseDeadline = Date.now() + 60000;
while (!fs.existsSync(path.join(root, 'release.txt')) && Date.now() < releaseDeadline) await new Promise(resolve => setTimeout(resolve, 50));
if (!fs.existsSync(path.join(root, 'release.txt'))) throw Error('Own fixture release timed out');
fs.writeFileSync(path.join(root, 'run-receipt.json'), JSON.stringify({ at: new Date().toISOString(), mode }));
if (mode === 'failed-exit') process.exitCode = 17;
`;
    fs.writeFileSync(path.join(f.root, 'payload.mjs'), payload);
    const command = JSON.stringify({
      schemaVersion: 1, executable: process.execPath, args: ['payload.mjs', f.root, mode], cwd: '.',
      resourceId: 'fixture-installed-game',
      inputs: [{ ref: 'payload.mjs', sha256: sha(payload), bytes: Buffer.byteLength(payload) }],
      artifacts: ['run-receipt.json'], resultRef: 'run-receipt.json',
    });
    fs.writeFileSync(path.join(f.root, 'command.json'), command);
    f.config.runner = { adapter: 'local', commands: { 'command.json': sha(command) } }; f.save();
    const created = await f.call(f.createArgs({ resource: 'fixture-installed-game' }));
    assert.equal(created.ok, true, JSON.stringify(created));
    const id = created.target.id;
    await f.call(['task', 'claim', id]);
    f.safeToRemove = false;
    const attemptId = randomUUID();
    const started = await f.call(['task', 'start', id, '--command', 'command.json', '--attempt', attemptId, '--request-id', randomUUID()]);
    assert.equal(started.ok, true, JSON.stringify(started));
    const entryDeadline = Date.now() + 15000;
    while (!fs.existsSync(path.join(f.root, 'entries.jsonl')) && Date.now() < entryDeadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(fs.existsSync(path.join(f.root, 'entries.jsonl')), true);
    // The payload marker precedes the supervisor's running receipt. Observe the
    // same run within the startup budget. Incomplete startup/identity observations
    // remain unknown and must still reach running before this deadline.
    const expectedRun = { runId: started.runId, attemptId, resourceId: 'fixture-installed-game' };
    let held;
    while (Date.now() < entryDeadline) {
      held = await f.call(['task', 'resume', id]);
      assert.equal(held.ok, true, JSON.stringify(held));
      assert.equal(held.runId, expectedRun.runId, JSON.stringify(held));
      const run = f.readTask(id).run;
      for (const [field, expected] of Object.entries(expectedRun)) {
        assert.equal(run[field], expected, JSON.stringify(run));
        assert.equal(run.inspection?.[field], expected, JSON.stringify(run));
      }
      assert.equal(run.state, held.runState, JSON.stringify(run));
      if (held.runState === 'running') break;
      assert.equal(held.runState, 'unknown', JSON.stringify(held));
      assert.ok(['starting', 'unknown'].includes(run.inspection.runnerState), JSON.stringify(run.inspection));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(held?.runState, 'running', JSON.stringify(held));
    if (mode === 'success') {
      const prematureProof = await f.call(['task', 'verify', id]);
      const refused = await f.call(['task', 'finish', id, '--evidence', prematureProof.verificationRef]);
      assert.equal(refused.error.code, 'RUN_NOT_COMPLETED');
    }
    fs.writeFileSync(path.join(f.root, 'release.txt'), 'Release own fixture');
    let observed, terminalRun;
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      observed = await f.call(['task', 'resume', id]);
      assert.equal(observed.ok, true, JSON.stringify(observed));
      terminalRun = f.readTask(id).run;
      assert.equal(terminalRun.state, observed.runState, JSON.stringify(terminalRun));
      assert.equal(terminalRun.runId, expectedRun.runId);
      if (['completed', 'failed'].includes(terminalRun.state)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(['completed', 'failed'].includes(terminalRun?.state), JSON.stringify(observed));
    f.safeToRemove = true;
    const entries = fs.readFileSync(path.join(f.root, 'entries.jsonl'), 'utf8').trim().split('\n');
    assert.equal(entries.length, 1);
    assert.ok(JSON.parse(fs.readFileSync(path.join(f.root, 'run-receipt.json'), 'utf8')).at);
    const proof = await f.call(['task', 'verify', id]);
    if (mode === 'wrong-files') {
      assert.equal(terminalRun.state, 'completed');
      assert.equal(proof.error.code, 'DEPLOYMENT_FILES_MISMATCH');
      assert.notEqual(f.readTask(id).state, 'completed');
    } else {
      assert.equal(proof.ok, true, JSON.stringify(proof));
      const finished = await f.call(['task', 'finish', id, '--evidence', proof.verificationRef]);
      if (mode === 'failed-exit') {
        assert.equal(terminalRun.state, 'failed');
        assert.equal(finished.error.code, 'TASK_BLOCKED');
        assert.equal(f.readTask(id).blocker, 'operation_failed');
      } else {
        assert.equal(terminalRun.state, 'completed');
        assert.equal(finished.result.state, 'completed', JSON.stringify(finished));
      }
    }
  });
}

test('manifest verifier matches holder identity while preserving exact recorded actor pins', t => {
  const f = fixture(t), task = f.task();
  const who = { sessionUuid: 'b1111111-1111-4111-8111-111111111111', name: 'Imported holder' };
  task.assignment.holder = { ...who, sessionUuid: who.sessionUuid.toUpperCase() };
  const original = structuredClone(task);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const profileBytes = fs.readFileSync(profileFile);
  assert.throws(() => verifyTaskCriterion(f.profile, task, f.successor), code('NOT_CURRENT_HOLDER'));
  const record = verifyTaskCriterion(f.profile, task, who);
  const file = path.join(f.root, '.nomera-shift', 'verifications', record.id + '.json');
  const bytes = fs.readFileSync(file);
  assert.equal(record.actorSessionId, who.sessionUuid);
  assert.equal(record.assignmentId, task.assignment.id);
  assert.equal(record.assignmentGeneration, task.assignment.generation);
  assert.deepEqual(record.expectedBinding, task.acceptance.criterion.expectedBinding);
  const args = { task, actor: who, verification: { ref: record.ref } };
  assert.equal(validateTaskVerification(f.profile, args), true);
  assert.throws(() => validateTaskVerification(f.profile, {
    ...args, actor: { ...who, sessionUuid: who.sessionUuid.toUpperCase() },
  }), code('VERIFICATION_STALE'), 'The actor pinned in an existing proof keeps exact bytes.');
  assert.throws(() => validateTaskVerification(f.profile, {
    ...args, task: { ...task, assignment: { ...task.assignment, generation: task.assignment.generation + 1 } },
  }), code('VERIFICATION_STALE'));
  assert.deepEqual(task, original);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readFileSync(profileFile), profileBytes);
});

test('native: old create event without deployment pins remains unavailable before current mapping or dispatch', async t => {
  const f = fixture(t, { native: true, controlledClock: true }), requestId = randomUUID();
  const args = f.createArgs({ 'request-id': requestId });
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  f.legacyCreateEvent(first.eventSeq);
  delete f.config.deployments; f.save();
  fs.unlinkSync(path.join(f.root, 'manifest.json'));
  for (const expired of [false, true]) {
    if (expired) f.expire();
    const before = f.snapshot(), refused = await f.call(args);
    assert.equal(refused.error?.code, 'REQUEST_REPLAY_UNAVAILABLE', JSON.stringify(refused));
    assert.equal(refused.error.details.dispatched, false);
    assert.equal(f.calls.includes('createTask'), false);
    assert.equal(f.calls.includes('getTask') || f.calls.includes('getRoleContext'), false);
    assert.deepEqual(f.snapshot(), before);
  }
});

test('native: deployment create refuses a comment request before binding reconstruction and expiry lookup', async t => {
  const f = fixture(t, { native: true, controlledClock: true }), requestId = randomUUID();
  const created = await f.call(['task', 'create', '--title', 'Original manual task',
    '--acceptance', 'Original manual criterion']);
  assert.equal(created.ok, true, JSON.stringify(created));
  const comment = await f.call(['task', 'comment', created.target.id, '--text', 'Original note',
    '--request-id', requestId]);
  assert.equal(comment.ok, true, JSON.stringify(comment));
  delete f.config.deployments; f.save();
  for (const expired of [false, true]) {
    if (expired) f.expire();
    const before = f.snapshot();
    const refused = await f.call(f.createArgs({ 'request-id': requestId }));
    assert.equal(refused.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(refused));
    assert.equal(f.calls.includes('createTask'), false);
    assert.equal(f.calls.includes('getTask') || f.calls.includes('getRoleContext'), false);
    assert.deepEqual(f.snapshot(), before);
  }
});

test('native: deployment replay preserves an accepted whitespace description exactly', async t => {
  const f = fixture(t, { native: true, controlledClock: true }), requestId = randomUUID();
  const args = f.createArgs({ 'request-id': requestId, acceptance: ' ' });
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(f.readTask(first.target.id).acceptance.criterion.description, ' ');
  delete f.config.deployments; f.save();
  const before = f.snapshot(), replay = await f.call(args);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.digest, first.digest);
  assert.equal(f.calls.includes('getTask') || f.calls.includes('getRoleContext'), false);
  assert.deepEqual(f.snapshot(), before);
  f.expire();
  const expired = f.snapshot(), aged = await f.call(args);
  assert.equal(aged.error?.code, 'ALREADY_COMMITTED', JSON.stringify(aged));
  assert.equal(aged.error.details.committed.digest, first.digest);
  assert.equal(f.calls.includes('createTask'), false);
  assert.deepEqual(f.snapshot(), expired);
  const changed = await f.call(f.createArgs({ 'request-id': requestId, acceptance: '  ' }));
  assert.equal(changed.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(changed));
  assert.equal(f.calls.includes('createTask'), false);
  assert.deepEqual(f.snapshot(), expired);
});
