import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Caller budget owner' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Next owner' };
const ACTIONS = ['renew', 'bind-resource', 'reassign', 'release'];
const context = (task) => ({ actor: A, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });
const fileKey = file => typeof file === 'string'
  ? (process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file)) : null;

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-assignment-caller-')));
  const profile = initializeProject(root, { id: 'assignment-caller-context' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const policy = value => {
    const data = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    data.policy = { ...(data.policy ?? {}), ...value };
    fs.writeFileSync(profileFile, JSON.stringify(data) + '\n');
  };
  policy({ coordinatorSessionUuids: [A.sessionUuid] });
  const store = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  const handles = [store];
  t.after(() => {
    for (const handle of handles) { try { handle.close(); } catch {} }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  const created = store.createTask({ id: randomUUID(), title: 'Continue the same assigned task',
    acceptance: 'Keep authority, assignment and original receipts.' }, context());
  const unassigned = store.getTask(created.target.id);
  const claimed = store.claimTask(unassigned.id, {}, context(unassigned));
  const task = store.getTask(claimed.target.id);
  return { root, projectId: profile.projectId, profileFile, dbPath: profile.dbPath, store, handles, task, policy };
}

function argsFor(f, action, requestId) {
  const flags = {
    project: f.root, 'agent-id': A.sessionUuid, agent: A.name,
    'request-id': requestId, revision: String(f.task.revision),
    assignment: f.task.assignment.id, generation: String(f.task.assignmentGeneration),
    ...(action === 'renew' ? { progress: 'Continue the existing work', evidence: 'fixture:progress',
      'renewal-number': String(f.task.assignment.renewalNumber) } : {}),
    ...(action === 'bind-resource' ? { resource: 'fixture:assigned-resource' } : {}),
    ...(action === 'reassign' || action === 'transfer' ? { 'to-agent-id': B.sessionUuid, 'to-agent': B.name,
      reason: 'Give the existing task to its next owner' } : {}),
    ...(action === 'release' ? { reason: 'Return the idle task', next: 'Select its next owner',
      evidence: 'fixture:handoff' } : {}),
  };
  return ['task', action, f.task.id,
    ...Object.entries(flags).flatMap(([name, value]) => ['--' + name, value])];
}

// Bind the original submitted operands before dispatch; short receipts retain their
// canonical digest, not a historical request body or today's task snapshot.
function submittedDigest(f, operation, input) {
  return createHash('sha256').update(canonicalJSON({
    projectId: f.projectId, operation, targetId: f.task.id, actor: { ...A, role: null },
    expectedRevision: f.task.revision, assignmentId: f.task.assignment.id,
    assignmentGeneration: f.task.assignmentGeneration,
    ...(operation === 'renew' ? { expectedRenewalNumber: f.task.assignment.renewalNumber } : {}),
    input,
  })).digest('hex');
}

const snapshot = f => ({ task: f.store.getTask(f.task.id),
  events: f.store.events({ limit: 1000 }).items });

async function call(t, f, args, phase = 'live') {
  let tick = 0, storesOpened = 0, profilesClosed = 0;
  const operationContext = createExecutionContext({ deadlineMs: 1000 }, { now: () => tick });
  const mocks = [], profileDescriptors = new Set();
  if (phase === 'profile') {
    const realOpen = fs.openSync, realClose = fs.closeSync;
    mocks.push(t.mock.method(fs, 'openSync', function (file, ...rest) {
      const descriptor = realOpen.call(this, file, ...rest);
      if (fileKey(file) === fileKey(f.profileFile)) profileDescriptors.add(descriptor);
      return descriptor;
    }));
    mocks.push(t.mock.method(fs, 'closeSync', function (descriptor, ...rest) {
      const result = realClose.call(this, descriptor, ...rest);
      if (profileDescriptors.delete(descriptor) && ++profilesClosed === 1) tick = 1000;
      return result;
    }));
  }
  let result;
  try {
    result = await runCLI(args, { cwd: f.root, env: {}, operationContext,
      openStore(options) {
        const real = openStore(options);
        f.handles.push(real);
        storesOpened++;
        // Real SQLite acquisition succeeds before the original caller expires.
        if (phase === 'store') tick = 1000;
        return real;
      },
    });
  } finally { for (const mock of mocks.reverse()) mock.mock.restore(); }
  assert.ok(Buffer.byteLength(result.output) <= 2048, result.output);
  assert.equal(result.output.endsWith('\n'), true);
  return { reply: { ...JSON.parse(result.output), exitCode: result.exitCode },
    storesOpened, profilesClosed, remainingMs: operationContext.remainingMs() };
}

for (const resource of [undefined, '']) {
  test('CLI bind-resource rejects ' + (resource === undefined ? 'missing' : 'empty') +
    ' resource before touching cold SQLite', async t => {
      const f = fixture(t);
      f.store.close();
      const writer = new DatabaseSync(f.dbPath);
      try { assert.equal(writer.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
      finally { writer.close(); }
      const before = fs.readFileSync(f.dbPath);
      const args = argsFor(f, 'bind-resource', randomUUID());
      const resourceIndex = args.indexOf('--resource');
      if (resource === undefined) args.splice(resourceIndex, 2);
      else args[resourceIndex + 1] = resource;
      let storesOpened = 0, inspections = 0, sidecarObserved = false;
      const result = await runCLI(args, { cwd: f.root, env: {},
        openStore(options) {
          storesOpened++;
          const real = openStore(options);
          f.handles.push(real);
          sidecarObserved ||= fs.existsSync(f.dbPath + '-wal') || fs.existsSync(f.dbPath + '-shm');
          for (const method of ['getRequestEvidence', 'getTask']) {
            const original = real[method].bind(real);
            real[method] = (...values) => { inspections++; return original(...values); };
          }
          return real;
        },
      });
      const reply = JSON.parse(result.output);
      const sameBytes = fs.readFileSync(f.dbPath).equals(before);
      const sidecarsRemain = fs.existsSync(f.dbPath + '-wal') || fs.existsSync(f.dbPath + '-shm');
      const reader = new DatabaseSync(f.dbPath, { readOnly: true });
      let journalMode;
      try { journalMode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
      finally { reader.close(); }
      t.diagnostic(JSON.stringify({ storesOpened, inspections, sameBytes,
        sidecarObserved, sidecarsRemain, journalMode }));
      assert.equal(result.exitCode, 1, result.output);
      assert.equal(reply.error?.code, 'ARGUMENT_MISSING', result.output);
      assert.equal(reply.error?.message, 'Option --resource is required.');
      assert.equal(storesOpened, 0);
      assert.equal(inspections, 0);
      assert.equal(sameBytes, true);
      assert.equal(sidecarObserved, false);
      assert.equal(sidecarsRemain, false);
      assert.equal(journalMode, 'delete');
    });
}

for (const action of ['transfer', 'reassign']) {
  test('CLI ' + action + ' rejects malformed handoff input before opening the writer', async t => {
    const f = fixture(t), before = snapshot(f);
    const cases = [
      ['--revision', '0', 'ARGUMENT_INVALID'],
      ['--assignment', 'x'.repeat(201), 'ARGUMENT_INVALID'],
      ['--generation', '-1', 'ARGUMENT_INVALID'],
      ['--to-agent-id', 'bad', 'TASK_OPERATION_INPUT_INVALID'],
      ['--to-agent', ' ', 'TASK_OPERATION_INPUT_INVALID'],
      ['--to-role', ' ', 'TASK_OPERATION_INPUT_INVALID'],
      ['--reason', undefined, 'ARGUMENT_MISSING'],
      ['--reason', ' ', 'INVALID_INPUT'],
      ['--reason', 'x'.repeat(10001), 'INVALID_INPUT'],
      ['taskId', ' ', 'ARGUMENT_INVALID'],
      ['extra', 'unused', 'ARGUMENT_INVALID'],
    ];
    const opened = [];
    for (const [field, value, code] of cases) {
      const key = randomUUID(), args = argsFor(f, action, key);
      if (field === 'taskId') args[2] = value;
      else if (field === 'extra') args.push(value);
      else if (field === '--to-role') args.push(field, value);
      else if (value === undefined) args.splice(args.indexOf(field), 2);
      else args[args.indexOf(field) + 1] = value;
      const { reply, storesOpened } = await call(t, f, args);
      assert.equal(reply.exitCode, 1, field);
      assert.equal(reply.error?.code, code, JSON.stringify(reply));
      assert.equal(f.store.getRequest(key), null);
      if (storesOpened) opened.push(field);
    }
    assert.deepEqual(snapshot(f), before);
    assert.deepEqual(opened, []);
  });

  test('CLI ' + action + ' recipient refusal leaves cold SQLite bytes unchanged', async t => {
    const f = fixture(t);
    f.store.close();
    const writer = new DatabaseSync(f.dbPath);
    try { assert.equal(writer.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
    finally { writer.close(); }
    const before = fs.readFileSync(f.dbPath);
    const args = [...argsFor(f, action, randomUUID()), '--to-role='];
    const { reply, storesOpened } = await call(t, f, args);
    assert.equal(reply.error?.code, 'TASK_OPERATION_INPUT_INVALID');
    const reader = new DatabaseSync(f.dbPath, { readOnly: true });
    try { assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'delete'); }
    finally { reader.close(); }
    assert.ok(fs.readFileSync(f.dbPath).equals(before));
    assert.equal(storesOpened, 0);
  });

  test('CLI ' + action + ' rejects a supplied invalid recipient role without transferring ownership', async t => {
    const f = fixture(t), before = snapshot(f);
    for (const flags of [['--to-role='], ['--to-role', '  '], ['--to-role', 'x'.repeat(201)]]) {
      const requestId = randomUUID();
      const { reply } = await call(t, f, [...argsFor(f, action, requestId), ...flags]);
      assert.equal(reply.exitCode, 1, JSON.stringify(reply));
      assert.equal(reply.error?.code, 'TASK_OPERATION_INPUT_INVALID', JSON.stringify(reply));
      assert.equal(f.store.getRequest(requestId), null);
      assert.deepEqual(snapshot(f), before);
    }
  });

  test('CLI ' + action + ' distinguishes an omitted recipient role from an exact named role on replay', async t => {
    for (const role of [undefined, '😀'.repeat(100)]) {
      const f = fixture(t), requestId = randomUUID(), args = argsFor(f, action, requestId);
      if (role !== undefined) args.push('--to-role', role);
      const input = { to: { ...B, ...(role === undefined ? {} : { role }) },
        reason: 'Give the existing task to its next owner' };
      const expectedDigest = submittedDigest(f, action, input);
      const differentRolePresenceDigest = submittedDigest(f, action, { ...input,
        to: role === undefined ? { ...B, role: null } : { ...B } });
      const first = (await call(t, f, args)).reply;
      assert.equal(first.exitCode, 0, JSON.stringify(first));
      const committed = snapshot(f), receipt = f.store.getRequest(requestId);
      assert.equal(committed.task.assignment.holder.sessionUuid, B.sessionUuid);
      assert.equal(committed.task.assignment.holder.role, role ?? null);
      assert.equal(Object.hasOwn(receipt, 'request'), false);
      assert.equal(receipt.digest, expectedDigest);
      assert.notEqual(receipt.digest, differentRolePresenceDigest);
      const replay = (await call(t, f, args)).reply;
      assert.equal(replay.replayed, true, JSON.stringify(replay));
      assert.equal(replay.eventSeq, first.eventSeq);
      assert.deepEqual(snapshot(f), committed);
      assert.deepEqual(f.store.getRequest(requestId), receipt);
    }
  });
}

for (const action of ACTIONS) {
  for (const phase of ['profile', 'store']) {
    test('CLI ' + action + ' cannot mutate after the original deadline expires during ' + phase,
      { timeout: 10000 }, async t => {
        const f = fixture(t), requestId = randomUUID(), before = snapshot(f);
        const result = await call(t, f, argsFor(f, action, requestId), phase);
        if (phase === 'profile') assert.equal(result.profilesClosed, 1, 'The real profile read completed.');
        else assert.equal(result.storesOpened, 1, 'The real SQLite store was acquired.');
        assert.equal(result.remainingMs, 0);
        assert.equal(result.reply.exitCode, 1, JSON.stringify(result.reply));
        assert.equal(result.reply.error?.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.reply));
        assert.deepEqual(snapshot(f), before, 'Expired callers must not change task, lease, assignment or events.');
        assert.equal(f.store.getRequest(requestId), null, 'No receipt may record a fresh mutation.');
      });
  }

  test('CLI ' + action + ' preserves ordinary SQLite success and exact receipt replay',
    { timeout: 10000 }, async t => {
      const f = fixture(t), requestId = action === 'release' ? randomUUID() : '  ' + action + '-key-ø-😀  ';
      const args = argsFor(f, action, requestId);
      const before = snapshot(f);
      const originalRenewInput = { progress: 'Continue the existing work', evidence: 'fixture:progress' };
      const renewalDigest = action === 'renew' ? submittedDigest(f, action, originalRenewInput) : null;
      const explicitNextDigest = action === 'renew' ? submittedDigest(f, action, { ...originalRenewInput,
        nextAction: 'Continue the existing work' }) : null;
      const first = (await call(t, f, args)).reply;
      assert.equal(first.exitCode, 0, JSON.stringify(first));
      assert.equal(first.ok, true, JSON.stringify(first));
      const committed = snapshot(f), receipt = f.store.getRequest(requestId);
      assert.ok(receipt);
      assert.equal(first.requestId, requestId);
      assert.equal(receipt.result.requestId, requestId);
      assert.equal(receipt.operation, action.replaceAll('-', '_'));
      if (action === 'renew') {
        assert.equal(committed.task.revision, before.task.revision);
        assert.deepEqual(committed.events, before.events);
        assert.equal(committed.task.assignment.renewalNumber, before.task.assignment.renewalNumber + 1);
      } else {
        assert.equal(committed.task.revision, before.task.revision + 1);
        assert.equal(committed.events.length, before.events.length + 1);
        assert.deepEqual(committed.events.slice(0, -1), before.events);
      }
      if (action === 'renew') {
        assert.equal(Object.hasOwn(receipt, 'request'), false);
        assert.equal(receipt.digest, renewalDigest);
        assert.notEqual(receipt.digest, explicitNextDigest);
        assert.equal(committed.task.assignment.id, before.task.assignment.id);
      } else if (action === 'bind-resource') {
        assert.equal(committed.task.resource, 'fixture:assigned-resource');
        assert.deepEqual(committed.task.assignment, before.task.assignment);
        assert.equal(committed.task.assignmentGeneration, before.task.assignmentGeneration);
      } else if (action === 'reassign') {
        assert.equal(committed.task.assignment.holder.sessionUuid, B.sessionUuid);
        assert.equal(committed.task.assignmentGeneration, before.task.assignmentGeneration + 1);
        // Historical receipt replay must still precede a fresh coordinator check.
        f.policy({ coordinatorSessionUuids: [] });
      } else {
        assert.equal(committed.task.assignment, null);
        assert.equal(committed.task.state, 'open');
        assert.equal(committed.task.assignmentGeneration, before.task.assignmentGeneration + 1);
      }
      const replay = (await call(t, f, args)).reply;
      assert.equal(replay.exitCode, 0, JSON.stringify(replay));
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true, JSON.stringify(replay));
      assert.equal(replay.eventSeq, receipt.result.eventSeq);
      assert.deepEqual(snapshot(f), committed, 'Replay cannot renew, bind, reassign or release a second time.');
      assert.deepEqual(f.store.getRequest(requestId), receipt);
    });
}
