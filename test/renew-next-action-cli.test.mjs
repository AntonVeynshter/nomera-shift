import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { beadsOptions } from './support/beads.mjs';

const ACTOR = { sessionUuid: 'ef4144b1-7951-47c1-a6d2-84603772c4b8', name: 'Renewal CLI fixture' };
const REQUEST_ID = 'renew-cli-request';
const ASSIGNMENT_ID = 'renew-cli-assignment';
const OLD_INPUT = { progress: 'Checked the fixture checkpoint.', evidence: 'fixture:checkpoint' };

function fixture(t, { replay = false, rejectTaskRead = false, suppliedRequestId = replay } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'shift-renew-next-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initializeProject(root, { id: 'renew-next-cli-fixture', ...beadsOptions() });
  const task = {
    id: 'renew-cli-task', projectId: 'renew-next-cli-fixture', revision: 7,
    title: 'Renew this fixture', state: 'in_progress', role: null, resource: null,
    assignmentGeneration: 1,
    assignment: {
      id: ASSIGNMENT_ID, generation: 1, holder: { ...ACTOR, role: null },
      claimedAt: '2033-05-18T03:33:20.000Z', expiresAt: '2033-05-18T04:33:20.000Z',
      renewalNumber: replay ? 9 : 0,
    },
    nextAction: 'Inspect the fixture result.', run: null, runHistory: [], blocker: null,
    lastConfirmed: null, comments: [], dependencies: [],
    acceptance: { criterion: 'Inspect the fixture.' },
  };
  const result = { task: { ...task, revision: replay ? 5 : 8 }, requestId: REQUEST_ID, eventSeq: 12 };
  const previous = replay ? {
    operation: 'renew', requestId: REQUEST_ID,
    request: { targetId: task.id, expectedRevision: 4, assignmentId: ASSIGNMENT_ID, input: { ...OLD_INPUT } },
    result,
  } : null;
  const calls = [];
  const requestIds = [];
  let opens = 0;
  let closes = 0;
  let taskReads = 0;
  let requestReads = 0;
  const options = {
    cwd: root, env: {},
    openStore: settings => {
      opens += 1;
      assert.equal(settings.initialize, false);
      return {
        getTask(id) {
          taskReads += 1;
          assert.equal(id, task.id);
          assert.equal(rejectTaskRead, false, 'an explicitly fenced renew needs no preliminary snapshot');
          return structuredClone(task);
        },
        getRequest(id) {
          requestReads += 1;
          if (suppliedRequestId) assert.equal(id, REQUEST_ID);
          else assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
          requestIds.push(id);
          return structuredClone(previous);
        },
        // Record public dispatch only; real renewal semantics live in the store tests.
        renewTask(id, input, context, mutationOptions = {}) {
          assert.deepEqual(mutationOptions, { includeOutcome: true,
            ...(suppliedRequestId ? {} : { outcomeContext: { priorDispatch: 'none' } }) });
          assert.equal(context.requestId, requestIds.at(-1));
          calls.push({ id, input: structuredClone(input), context: structuredClone(context) });
          const dispatchedResult = { ...structuredClone(result), requestId: context.requestId };
          return mutationOptions.includeOutcome
            ? { result: dispatchedResult, replayed: replay }
            : dispatchedResult;
        },
        close() { closes += 1; },
      };
    },
  };
  const args = ['task', 'renew', task.id, '--project', root,
    '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
    ...(suppliedRequestId ? ['--request-id', REQUEST_ID] : []),
    '--progress', OLD_INPUT.progress, '--evidence', OLD_INPUT.evidence, '--renewal-number', '0'];
  return {
    calls, get requestId() { return requestIds.at(-1); },
    get opens() { return opens; }, get closes() { return closes; },
    get taskReads() { return taskReads; }, get requestReads() { return requestReads; },
    async call(extra = []) {
      const reply = await runCLI([...args, ...extra], options);
      assert.ok(Buffer.byteLength(reply.output, 'utf8') <= 2048);
      assert.equal(existsSync(join(root, '.nomera-shift', 'coordination.sqlite')), false);
      return { exitCode: reply.exitCode, ...JSON.parse(reply.output) };
    },
  };
}

test('renew without --next retains the exact legacy replay payload and fences', async t => {
  const f = fixture(t, { replay: true });
  const reply = await f.call();
  assert.equal(reply.exitCode, 0, JSON.stringify(reply));
  assert.equal(reply.replayed, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].id, 'renew-cli-task');
  assert.deepEqual(f.calls[0].input, OLD_INPUT);
  assert.equal(Object.hasOwn(f.calls[0].input, 'nextAction'), false);
  assert.deepEqual(f.calls[0].context, {
    requestId: REQUEST_ID, actor: ACTOR, expectedRevision: 4, assignmentId: ASSIGNMENT_ID,
    expectedRenewalNumber: 0,
  });
  assert.equal(f.opens, 1);
  assert.equal(f.closes, 1);
});

test('renew --next dispatches the exact explicit text with the observed fences', async t => {
  const f = fixture(t);
  const nextAction = '  Check “résumé” → step №2.\nKeep these spaces.  ';
  const reply = await f.call(['--next', nextAction]);
  assert.equal(reply.exitCode, 0, JSON.stringify(reply));
  assert.equal(reply.requestId, f.requestId);
  assert.equal(reply.ok, true);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].input, { ...OLD_INPUT, nextAction });
  assert.equal(Object.hasOwn(f.calls[0].input, 'nextAction'), true);
  assert.deepEqual(f.calls[0].context, {
    requestId: f.requestId, actor: ACTOR, expectedRevision: 7, assignmentId: ASSIGNMENT_ID,
    expectedRenewalNumber: 0,
    assignmentGeneration: 1,
  });
  assert.equal(f.opens, 1);
  assert.equal(f.closes, 1);
});

test('public help advertises --next as an optional renewal flag without opening a store', async () => {
  const reply = await runCLI(['task', 'renew', '--help'], {
    cwd: tmpdir(), env: {}, openStore() { throw new Error('Help must not open a store.'); },
  });
  assert.equal(reply.exitCode, 0, reply.output);
  assert.ok(Buffer.byteLength(reply.output, 'utf8') <= 2048);
  const help = JSON.parse(reply.output);
  assert.ok(help.usage.some(line => line.includes('nomera-shift task renew ID --renewal-number N --progress TEXT --evidence REF [--next TEXT]')));
});

test('an explicit empty or valueless --next is rejected instead of becoming omission', async t => {
  const f = fixture(t);
  const empty = await f.call(['--next=']);
  assert.equal(empty.exitCode, 1);
  assert.equal(empty.error.code, 'ARGUMENT_MISSING');
  assert.equal(f.calls.length, 0);
  const opensBeforeMissing = f.opens;
  const missing = await f.call(['--next']);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.error.code, 'ARGUMENT_MISSING');
  assert.equal(f.calls.length, 0);
  assert.equal(f.opens, opensBeforeMissing);
  assert.equal(f.closes, f.opens);
});

test('explicitly fenced renew does not need a preliminary task snapshot, including exact replay', async t => {
  for (const replay of [false, true]) {
    const f = fixture(t, { replay, rejectTaskRead: true, suppliedRequestId: true });
    const revision = replay ? 4 : 7;
    const nextAction = 'Inspect the exact next checkpoint.';
    const extra = ['--revision', String(revision), '--assignment', ASSIGNMENT_ID,
      ...(replay ? [] : ['--generation', '1', '--next', nextAction])];
    const reply = await f.call(extra);
    assert.equal(reply.exitCode, 0, JSON.stringify(reply));
    assert.equal(reply.ok, true);
    assert.equal(Boolean(reply.replayed), replay);
    assert.equal(f.taskReads, 0, 'skip the redundant snapshot, not the authoritative mutation');
    assert.equal(f.requestReads, 1, 'keep durable receipt lookup in the CLI');
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].context, {
      requestId: REQUEST_ID, actor: ACTOR, expectedRevision: revision, assignmentId: ASSIGNMENT_ID,
      expectedRenewalNumber: 0,
      ...(replay ? {} : { assignmentGeneration: 1 }),
    });
    assert.deepEqual(f.calls[0].input, replay ? OLD_INPUT : { ...OLD_INPUT, nextAction });
    assert.equal(f.opens, 1);
    assert.equal(f.closes, 1);
  }
});

test('renew still reads the task when assignment, revision or generation must be derived', async t => {
  for (const extra of [[], ['--revision', '7'], ['--assignment', ASSIGNMENT_ID],
    ['--revision', '7', '--assignment', ASSIGNMENT_ID]]) {
    const f = fixture(t);
    const reply = await f.call(extra);
    assert.equal(reply.exitCode, 0, JSON.stringify(reply));
    assert.equal(reply.requestId, f.requestId);
    assert.equal(f.taskReads, 1);
    assert.equal(f.requestReads, 1);
    assert.deepEqual(f.calls[0].context, {
      requestId: f.requestId, actor: ACTOR, expectedRevision: 7, assignmentId: ASSIGNMENT_ID,
    expectedRenewalNumber: 0,
      assignmentGeneration: 1,
    });
    assert.equal(f.closes, 1);
  }
});

test('supplied renewal ID without original fences stays indeterminate without reading the current task or dispatching', async t => {
  for (const extra of [[], ['--revision', '7'], ['--assignment', ASSIGNMENT_ID],
    ['--revision', '7', '--assignment', ASSIGNMENT_ID]]) {
    const f = fixture(t, { suppliedRequestId: true });
    const reply = await f.call(extra);
    assert.equal(reply.exitCode, 1, JSON.stringify(reply));
    assert.equal(reply.requestId, REQUEST_ID);
    assert.equal(reply.error?.code, 'REQUEST_REPLAY_UNAVAILABLE', JSON.stringify(reply));
    assert.equal(reply.error?.details?.requestId, REQUEST_ID);
    assert.equal(reply.error?.details?.dispatched, false);
    assert.equal(reply.error?.details?.indeterminate, true);
    assert.notEqual(reply.effect, 'absent');
    assert.equal(f.calls.length, 0);
    assert.equal(f.taskReads, 0, 'Current fences cannot replace the original missing operands.');
    assert.equal(f.requestReads, 1);
    assert.equal(f.opens, 1);
    assert.equal(f.closes, 1);
  }
});

test('renew refuses missing and invalid counters before profile or Store access', async () => {
  let opened = 0;
  const args = ['task', 'renew', 'renew-cli-task', '--project', join(tmpdir(), 'not-opened-renew-profile'),
    '--progress', OLD_INPUT.progress, '--evidence', OLD_INPUT.evidence];
  for (const value of [undefined, '', '-1', '+1', '1.5', ' 0', '0x1', String(Number.MAX_SAFE_INTEGER + 1)]) {
    const extra = value === undefined ? [] : ['--renewal-number=' + value];
    const reply = await runCLI([...args, ...extra], {
      cwd: tmpdir(), env: {}, openStore() { opened += 1; throw new Error('Counter refusal must precede Store.'); },
    });
    assert.equal(reply.exitCode, 1);
    assert.equal(JSON.parse(reply.output).error.code,
      value === undefined || value === '' ? 'ARGUMENT_MISSING' : 'ARGUMENT_INVALID');
    assert.ok(Buffer.byteLength(reply.output, 'utf8') <= 2048);
  }
  assert.equal(opened, 0);
});

test('renew replay retains the explicitly supplied old counter across repeated caller invocations', async t => {
  const f = fixture(t, { replay: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reply = await f.call();
    assert.equal(reply.exitCode, 0, JSON.stringify(reply));
    assert.equal(reply.replayed, true);
  }
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[0].context, f.calls[1].context);
  assert.equal(f.calls[0].context.expectedRenewalNumber, 0,
    'the current task counter is 9; it cannot replace the originally supplied 0');
  assert.equal(f.opens, 2);
  assert.equal(f.closes, 2);
});
