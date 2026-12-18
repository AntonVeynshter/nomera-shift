import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { runCLI } from '../src/cli.mjs';
import { inspectRun } from '../src/lifecycle.mjs';
import { beadsOptions } from './support/beads.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const bytes = Buffer.from('One ready preparation payload.\n');
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

function readAfter(store, receipt) {
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

async function waitFor(probe, description) {
  const deadline = Date.now() + 30000;
  do {
    const value = await probe();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

test('public start executes zero payloads while preparation is blocked and exactly one after prerequisites complete', { timeout: 180000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-preparation-launch-'));
  const actor = { sessionUuid: randomUUID(), name: 'Preparation launch fixture' };
  const profile = initializeProject(root, { id: 'preparation-launch-fixture', ...beadsOptions() });
  const payload = path.join(root, 'payload.mjs'), counter = path.join(root, 'independent-counter');
  // The actual payload has no Shift imports or receipt reads. Every entry writes
  // a distinct witness, even if a duplicate would then fail the artifact write.
  fs.writeFileSync(payload, [
    "import fs from 'node:fs'; import path from 'node:path'; import { randomUUID } from 'node:crypto';",
    "const root = process.argv[2], directory = path.join(root, 'independent-counter');",
    "fs.mkdirSync(directory, { recursive: true });",
    "fs.writeFileSync(path.join(directory, randomUUID() + '.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });",
    "fs.writeFileSync(path.join(root, 'artifact.txt'), 'One ready preparation payload.\\n', { flag: 'wx' });",
  ].join('\n'));
  const command = Buffer.from(JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: [payload, root], cwd: '.', artifacts: ['artifact.txt'], resultRef: 'artifact.txt' }) + '\n');
  fs.writeFileSync(path.join(root, 'command.json'), command);
  const config = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
  config.roles = [{ id: 'scene', capacity: 2 }];
  config.policy = { ...config.policy, preparationClaimRoleIds: ['scene'] };
  config.runner = { adapter: 'local', commands: { 'command.json': hash(command) } };
  fs.writeFileSync(profile.profileFile, JSON.stringify(config));
  const now = 2000000000000;
  const factory = options => openStore({ ...options, now: () => now });
  const store = factory({ ...profile, initialize: true, authorize: () => true, verifyEvidence: () => true });
  let passed = false, startedRunId;
  t.after(async () => {
    store.close();
    if (startedRunId) {
      try { await waitFor(async () => {
        const observed = await inspectRun({ projectRoot: root, runId: startedRunId });
        return ['succeeded', 'failed'].includes(observed.state);
      }, 'the own payload terminal receipt'); }
      catch (error) { passed = false; t.diagnostic(error.message); }
    }
    if (passed) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    else t.diagnostic('Failure evidence retained: ' + root);
  });
  const call = async args => {
    const result = await runCLI([...args, '--project', root], { cwd: root, openStore: factory,
      env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name } });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  const entries = () => fs.existsSync(counter) ? fs.readdirSync(counter).filter(file => file.endsWith('.json')).length : 0;
  const prerequisite = readAfter(store, store.createTask({ title: 'Prerequisite', acceptance: 'Fixture prerequisite proof.' }, context(actor)));
  const task = readAfter(store, store.createTask({ title: 'Prepared output', role: 'scene', resource: 'scene:payload',
    dependencies: [prerequisite.id], acceptance: { criterion: {
      type: 'sha256', artifact: 'artifact.txt', expectedSha256: hash(bytes),
    } } }, context(actor)));
  assert.equal((await call(['task', 'claim', task.id, '--prepare', '--request-id', 'prepare-public-payload'])).ok, true);
  const prepared = store.getTask(task.id), eventsBefore = store.events({});
  const denied = await call(['task', 'start', task.id, '--command', 'command.json',
    '--attempt', 'blocked-attempt', '--request-id', 'blocked-start']);
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.equal(denied.error.code, 'DEPENDENCY_BLOCKED');
  assert.equal(entries(), 0);
  assert.deepEqual(store.getTask(task.id), prepared);
  assert.deepEqual(store.events({}), eventsBefore);
  assert.equal(store.getRequest('blocked-start'), null);
  const operationRoot = path.join(root, '.nomera-shift', 'operations');
  const reserved = fs.readdirSync(operationRoot);
  assert.equal(reserved.length, 1, 'A refused attempt may retain its non-executing reservation.');
  assert.equal(fs.existsSync(path.join(operationRoot, reserved[0], 'launch-claim.json')), false);
  assert.equal((await inspectRun({ projectRoot: root, runId: reserved[0] })).state, 'reserved');
  const resumedWithoutRun = await call(['task', 'resume', task.id, '--request-id', 'resume-without-operation']);
  assert.equal(resumedWithoutRun.ok, false);
  assert.equal(resumedWithoutRun.error.code, 'RUNNER_RESPONSE_INVALID');
  assert.equal(entries(), 0);
  assert.deepEqual(store.getTask(task.id), prepared);
  assert.deepEqual(store.events({}), eventsBefore);
  assert.equal(store.getRequest('resume-without-operation'), null);

  let readyPrerequisite = readAfter(store, store.claimTask(prerequisite.id, {}, context(actor, prerequisite)));
  readyPrerequisite = readAfter(store, store.finishTask(prerequisite.id, { verification: { ref: 'fixture:prerequisite-proof' } },
    context(actor, readyPrerequisite)));
  assert.equal(readyPrerequisite.state, 'completed');
  // This is a new intended launch after the prerequisite changed, not a retry
  // of an unknown mutation: the refused attempt above has no task receipt/latch.
  const startArgs = ['task', 'start', task.id, '--command', 'command.json',
    '--attempt', 'ready-attempt', '--request-id', 'ready-start'];
  const started = await call(startArgs);
  assert.equal(started.ok, true, JSON.stringify(started));
  const admitted = store.getTask(task.id);
  startedRunId = admitted.run.runId;
  assert.notEqual(admitted.assignment.preparation, true);
  assert.equal(admitted.assignment.id, prepared.assignment.id);
  assert.equal(admitted.assignment.expiresAt, prepared.assignment.expiresAt);
  assert.deepEqual(admitted.dependencies, prepared.dependencies);
  await waitFor(() => entries() === 1, 'one independent payload entry');
  const terminal = await waitFor(async () => {
    const observed = await inspectRun({ projectRoot: root, runId: startedRunId });
    return ['succeeded', 'failed'].includes(observed.state) ? observed : false;
  }, 'the original payload outcome');
  assert.equal(terminal.state, 'succeeded');
  assert.equal(terminal.outcome.exitCode, 0);
  assert.deepEqual(fs.readFileSync(path.join(root, 'artifact.txt')), bytes);
  const receipt = store.getRequest('ready-start'), replayBefore = store.events({});
  const replay = await call(startArgs);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.deepEqual(store.getTask(task.id), admitted);
  assert.equal(entries(), 1);
  assert.deepEqual(store.getRequest('ready-start'), receipt);
  assert.deepEqual(store.events({}), replayBefore);
  assert.equal((await call(['task', 'resume', task.id, '--request-id', 'observe-original-run'])).ok, true);
  const verified = await call(['task', 'verify', task.id]);
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.sha256, hash(bytes));
  const finished = await call(['task', 'finish', task.id, '--evidence', verified.verificationRef,
    '--request-id', 'finish-ready-payload']);
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(finished.target.id, task.id);
  assert.equal(finished.result.state, 'completed');
  assert.equal(readAfter(store, finished).state, 'completed');
  assert.equal(entries(), 1);
  assert.equal(store.events({}).items.filter(event => event.action === 'launch').length, 1);
  passed = true;
});
