import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Generation caller fixture' };
const TASK_ID = 'generation-launch-task';
const ASSIGNMENT_ID = 'generation-launch-assignment';

function fixture(t, historical) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-cli-generation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  initializeProject(root, { id: 'cli-generation-fixture' });
  const commandRef = 'command.json';
  const commandBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: ['--version'], cwd: '.', artifacts: ['result.txt'], resultRef: 'result.txt' }) + '\n');
  fs.writeFileSync(path.join(root, commandRef), commandBytes, { flag: 'wx' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.runner = { adapter: 'local', commands: {
    [commandRef]: createHash('sha256').update(commandBytes).digest('hex'),
  } };
  fs.writeFileSync(profileFile, JSON.stringify(profile) + '\n');
  const requestId = historical ? 'historical-launch-generation' : 'fresh-launch-generation';
  const task = {
    id: TASK_ID, projectId: profile.projectId, revision: 9, assignmentGeneration: 7,
    title: 'A retained caller fence', state: 'in_progress', role: null, resource: 'fixture-cpu',
    assignment: { id: ASSIGNMENT_ID, generation: 7, holder: { ...ACTOR, role: null },
      claimedAt: '2033-05-18T03:33:20.000Z', expiresAt: '2099-05-18T04:33:20.000Z' },
    nextAction: 'Inspect this exact attempt.', run: null, runHistory: [], blocker: null,
    lastConfirmed: null, comments: [], dependencies: [],
    acceptance: { criterion: { type: 'manual', description: 'Inspect the fixture.' } },
  };
  const previous = historical ? {
    operation: 'launch', requestId,
    request: { operation: 'launch', targetId: TASK_ID, expectedRevision: 5,
      assignmentId: ASSIGNMENT_ID, input: { reservation: {
        attemptId: 'generation-attempt', commandRef,
      } } },
  } : null;
  const calls = { opens: 0, tasks: 0, requests: 0, launch: 0, closes: 0 };
  let received;
  const options = {
    cwd: root, env: {},
    openStore(settings) {
      calls.opens++;
      assert.equal(settings.initialize, false);
      return {
        getTask(id) { calls.tasks++; assert.equal(id, TASK_ID); return structuredClone(task); },
        getRequest(id) { calls.requests++; assert.equal(id, requestId); return structuredClone(previous); },
        authorizeLaunchTask() { assert.fail('The trusted caller port must prevent a real lifecycle admission.'); },
        close() { calls.closes++; },
      };
    },
    async launch(input) {
      calls.launch++;
      received = input;
      assert.equal(input.profile.root, root);
      assert.equal(input.task.id, TASK_ID);
      assert.deepEqual(input.actor, ACTOR);
      assert.equal(input.requestId, requestId);
      assert.equal(input.commandRef, commandRef);
      assert.equal(input.attemptId, 'generation-attempt');
      assert.equal(typeof input.onReservation, 'function');
      assert.equal(typeof input.onCommitted, 'function');
      const run = { runId: 'run-generation-fixture', attemptId: input.attemptId,
        commandRef, state: 'uninspected', receiptRef: '.nomera-shift/operations/run-generation-fixture/receipt.json' };
      return { task: { ...task, run }, requestId, observationOnly: true,
        observation: { runId: run.runId, state: 'reserved', receiptRef: run.receiptRef,
          detailsRef: run.receiptRef, observedAt: '2033-05-18T03:33:21.000Z' } };
    },
  };
  return {
    root, task, previous, calls, commandBytes, get received() { return received; },
    async call() {
      return runCLI(['task', 'start', TASK_ID, '--project', root,
        '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name, '--request-id', requestId,
        '--command', commandRef, '--attempt', 'generation-attempt'], options);
    },
  };
}

for (const historical of [false, true]) {
  test(historical
    ? 'CLI start preserves historical assignment-generation absence through the launch port'
    : 'CLI start forwards the actual observed assignment generation through the launch port', async t => {
    const f = fixture(t, historical);
    const before = structuredClone(f.previous);
    const result = await f.call();
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    assert.equal(result.output.endsWith('\n'), true);
    assert.equal(JSON.parse(result.output).task.id, TASK_ID);
    assert.equal(f.received.expectedRevision, historical ? 5 : f.task.revision);
    assert.equal(f.received.assignmentId, ASSIGNMENT_ID);
    assert.equal(Object.hasOwn(f.received, 'assignmentGeneration'), !historical);
    if (!historical) assert.equal(f.received.assignmentGeneration, f.task.assignmentGeneration);
    assert.deepEqual(f.previous, before, 'The original receipt is not updated from the current task.');
    assert.deepEqual(f.calls, { opens: 1, tasks: 1, requests: 1, launch: 1, closes: 1 });
    assert.deepEqual(fs.readFileSync(path.join(f.root, 'command.json')), f.commandBytes);
    assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
    assert.equal(fs.existsSync(path.join(f.root, 'result.txt')), false);
  });
}
