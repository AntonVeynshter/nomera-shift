import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Release CLI owner' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Release CLI next owner' };
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-release-cli-')));
  const profile = initializeProject(root, { id: 'release-cli-fixture' });
  const settings = taskStoreOptions(profile);
  const handles = [];
  const open = (extra = {}) => {
    const store = openStore({ ...settings, authorize: () => true, ...extra });
    handles.push(store);
    return store;
  };
  const store = open({ initialize: true });
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  t.after(() => {
    for (const handle of handles) { try { handle.close(); } catch {} }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const freshTask = (receipt, id) => {
    assert.deepEqual(receipt.target, { kind: 'task', id });
    const task = store.getTask(id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  const create = (input = {}) => {
    const submitted = { id: randomUUID(), title: 'Release the existing task',
      acceptance: 'Keep the task and original evidence.', ...input };
    return freshTask(store.createTask(submitted, context(A)), submitted.id);
  };
  const claim = (task, actor = A) => freshTask(
    store.claimTask(task.id, {}, context(actor, task)), task.id);
  const policy = value => {
    const file = path.join(root, '.nomera-shift', 'profile.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.policy = { ...(data.policy ?? {}), ...value };
    fs.writeFileSync(file, JSON.stringify(data) + '\n');
  };
  const call = async (args, actor = A, extra = {}) => {
    const result = await runCLI([...args, '--project', root,
      '--agent-id', actor.sessionUuid, '--agent', actor.name], { cwd: root, env: {}, ...extra });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
    assert.equal(result.output.endsWith('\n'), true);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  return { root, profile, settings, store, handles, open, create, claim, freshTask, policy, call };
}

function releaseArgs(task, requestId, overrides = {}) {
  const flags = { 'request-id': requestId, revision: String(task.revision),
    assignment: task.assignment?.id, generation: String(task.assignmentGeneration),
    reason: 'Hand back the idle work.', next: 'Select the next owner.', ...overrides };
  return ['task', 'release', task.id,
    ...Object.entries(flags).flatMap(([name, value]) => value === undefined ? [] : ['--' + name, value])];
}

const events = f => f.store.events({ limit: 1000 }).items;

// The operands are captured before dispatch; never reconstruct history from a later task.
function originalDigest(f, operation, task, input, actor = A) {
  return createHash('sha256').update(canonicalJSON({
    projectId: f.profile.projectId, operation, targetId: task.id, actor: { ...actor, role: null },
    expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration, input,
  })).digest('hex');
}

test('ordinary CLI releases a native 200-unit task ID with explicit fences and no preliminary observation', async t => {
  const f = fixture(t);
  const task = f.claim(f.create({ id: '😀'.repeat(100) }));
  const requestId = randomUUID();
  const reason = '  Handing off work.\nKeep these spaces.  ';
  const next = '  Read the existing criterion.  ';
  const digest = originalDigest(f, 'release', task, { reason, nextAction: next });
  const beforeEvents = events(f);
  let calls = 0, closes = 0, nativeOutcome;
  const reply = await f.call(releaseArgs(task, requestId, { reason, next }), A, {
    inspect() { assert.fail('release must not inspect a run'); },
    openStore(options) {
      assert.equal(options.initialize, false);
      const real = openStore(options);
      f.handles.push(real);
      return { ...real,
        getTask() { assert.fail('explicit release needs no preliminary task snapshot'); },
        getRequest() { assert.fail('explicit release lets Store perform canonical replay'); },
        releaseTask(id, input, receivedContext, mutationOptions) {
          calls++;
          assert.equal(id, task.id);
          assert.deepEqual(input, { reason, nextAction: next });
          assert.deepEqual(receivedContext, { actor: A, requestId, expectedRevision: task.revision,
            assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration });
          assert.deepEqual(mutationOptions, { includeOutcome: true });
          nativeOutcome = real.releaseTask(id, input, receivedContext, mutationOptions);
          return nativeOutcome;
        },
        close() { closes++; real.close(); },
      };
    },
  });
  assert.equal(reply.exitCode, 0, JSON.stringify(reply));
  assert.equal(reply.ok, true);
  assert.equal(nativeOutcome.replayed, false, 'The real Store reports a fresh commit.');
  assert.equal(reply.replayed, false, 'The short public reply preserves the fresh outcome.');
  assert.equal(Object.hasOwn(reply, 'detail'), false, 'The native short receipt fits inline.');
  assert.equal(reply.taskId, task.id);
  assert.equal(reply.revision, nativeOutcome.result.revision);
  assert.equal(reply.eventSeq, nativeOutcome.result.eventSeq);
  assert.deepEqual(reply.result, nativeOutcome.result.result);
  assert.equal(calls, 1);
  assert.equal(closes, 1);
  const released = f.store.getTask(task.id);
  assert.equal(released.id, task.id);
  assert.equal(released.assignment, null);
  assert.equal(released.state, 'open');
  assert.equal(released.revision, task.revision + 1);
  assert.equal(released.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(released.nextAction, next);
  for (const key of ['acceptance', 'comments', 'run', 'runHistory', 'lastConfirmed']) {
    assert.deepEqual(released[key], task[key], key + ' must be retained');
  }
  const receipt = f.store.getRequest(requestId);
  assert.equal(receipt.digest, digest, 'Raw text, absent evidence and original generation keep their exact intent.');
  assert.deepEqual(receipt.result, nativeOutcome.result);
  const afterEvents = events(f);
  assert.equal(afterEvents.length, beforeEvents.length + 1);
  assert.deepEqual(afterEvents.slice(0, -1), beforeEvents);
  assert.equal(afterEvents.at(-1).action, 'release');
  assert.deepEqual(afterEvents.at(-1).details.previousAssignment, task.assignment);
  assert.equal(afterEvents.at(-1).details.releaseAuthority, 'holder');
});

test('exact CLI release replay retains the original receipt after a different owner claims the task', async t => {
  const f = fixture(t);
  const task = f.claim(f.create());
  const requestId = '  replay-key-ø-😀  ';
  const args = releaseArgs(task, requestId, { evidence: 'proof:original-handoff' });
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  const receipt = f.store.getRequest(requestId);
  const nextOwner = f.claim(f.store.getTask(task.id), B);
  const before = events(f);
  const replay = await f.call(args);
  assert.equal(replay.exitCode, 0, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, receipt.result.eventSeq);
  assert.equal(replay.revision, receipt.result.revision);
  assert.deepEqual(replay.result, receipt.result.result);
  assert.equal(replay.result.state, 'open');
  assert.equal(replay.result.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(before.find(event => event.seq === receipt.result.eventSeq).details.assignmentAfter, null);
  assert.deepEqual(f.store.getTask(task.id), nextOwner);
  assert.deepEqual(events(f), before);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  const conflict = await f.call(releaseArgs(task, requestId, {
    evidence: 'proof:original-handoff', reason: 'Changed release intent.',
  }));
  assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
  assert.deepEqual(f.store.getTask(task.id), nextOwner);
  assert.deepEqual(events(f), before);
});

test('CLI release refuses a foreign holder and uses the existing explicit coordinator grant', async t => {
  const f = fixture(t);
  const task = f.claim(f.create(), B);
  const deniedId = randomUUID();
  const before = events(f);
  const refused = await f.call(releaseArgs(task, deniedId), A);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.error.code, 'NOT_AUTHORIZED');
  assert.equal(f.store.getRequest(deniedId), null);
  assert.deepEqual(f.store.getTask(task.id), task);
  assert.deepEqual(events(f), before);
  f.policy({ coordinatorSessionUuids: [A.sessionUuid] });
  const requestId = randomUUID();
  const released = await f.call(releaseArgs(task, requestId), A);
  assert.equal(released.exitCode, 0, JSON.stringify(released));
  assert.equal(f.store.getTask(task.id).assignment, null);
  assert.deepEqual(events(f).at(-1).details.previousAssignment, task.assignment);
  assert.equal(events(f).at(-1).details.releaseAuthority, 'coordinator');
  const receipt = f.store.getRequest(requestId);
  const committedEvents = events(f);
  f.policy({ coordinatorSessionUuids: [] });
  const replay = await f.call(releaseArgs(task, requestId), A);
  assert.equal(replay.replayed, true, JSON.stringify(replay));
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  assert.deepEqual(events(f), committedEvents);
});

test('CLI release preserves absent generation and rejects stale observed fences without effects', async t => {
  const f = fixture(t);
  const task = f.claim(f.create());
  const before = events(f);
  const cases = [
    [{ generation: String(task.assignmentGeneration + 1) }, 'STALE_ASSIGNMENT'],
    [{ generation: undefined }, 'INVALID_INPUT'],
    [{ assignment: '😀'.repeat(100) }, 'STALE_ASSIGNMENT'],
    [{ revision: String(task.revision - 1) }, 'REVISION_CONFLICT'],
  ];
  for (const [overrides, code] of cases) {
    const requestId = randomUUID();
    let captured;
    const reply = await f.call(releaseArgs(task, requestId, overrides), A, {
      openStore(options) {
        const real = openStore(options);
        f.handles.push(real);
        return { ...real, releaseTask(id, input, receivedContext, mutationOptions) {
          captured = structuredClone(receivedContext);
          return real.releaseTask(id, input, receivedContext, mutationOptions);
        } };
      },
    });
    assert.equal(reply.exitCode, 1, JSON.stringify(reply));
    assert.equal(reply.error.code, code, JSON.stringify(reply));
    if (Object.hasOwn(overrides, 'generation') && overrides.generation === undefined) {
      assert.equal(Object.hasOwn(captured, 'assignmentGeneration'), false);
      assert.equal(reply.error.details.field, 'assignmentGeneration');
    }
    if (overrides.assignment) assert.equal(captured.assignmentId, overrides.assignment);
    assert.equal(f.store.getRequest(requestId), null);
    assert.deepEqual(f.store.getTask(task.id), task);
    assert.deepEqual(events(f), before);
  }
});

test('CLI release retains the native linked uninspected run without inspecting or replacing it', async t => {
  const f = fixture(t);
  let task = f.claim(f.create({ resource: 'fixture:release-resource' }));
  task = f.freshTask(f.store.waitTask(task.id, { run: { runId: 'retained-run', attemptId: 'retained-attempt',
    resourceId: task.resource }, nextAction: 'Inspect this existing run.' }, context(A, task)), task.id);
  const requestId = randomUUID();
  const before = structuredClone(task);
  const digest = originalDigest(f, 'release', task,
    { reason: 'Hand back the idle work.', nextAction: 'Select the next owner.' });
  const reply = await f.call(releaseArgs(task, requestId), A, {
    inspect() { assert.fail('release must not inspect or fabricate a run observation'); },
  });
  assert.equal(reply.exitCode, 0, JSON.stringify(reply));
  const released = f.store.getTask(task.id);
  assert.equal(released.assignment, null);
  assert.equal(released.state, 'waiting');
  for (const key of ['run', 'runHistory', 'lastConfirmed', 'resource', 'acceptance']) {
    assert.deepEqual(released[key], before[key], key + ' must be retained');
  }
  assert.equal(released.run.state, 'uninspected');
  assert.equal(f.store.getRequest(requestId).digest, digest);
});

for (const [label, overrides] of [
  ['blank reason', { reason: ' ' }],
  ['invalid supplied generation', { generation: '-1' }],
]) {
  test('CLI release syntax refusal keeps cold SQLite unchanged: ' + label, async t => {
    const f = fixture(t), task = f.claim(f.create());
    f.store.close();
    const writer = new DatabaseSync(f.profile.dbPath);
    try { assert.equal(writer.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
    finally { writer.close(); }
    const before = fs.readFileSync(f.profile.dbPath);
    let storesOpened = 0;
    const reply = await f.call(releaseArgs(task, randomUUID(), overrides), A, {
      openStore(options) {
        storesOpened++;
        const real = openStore(options);
        f.handles.push(real);
        return real;
      },
    });
    assert.equal(reply.exitCode, 1, JSON.stringify(reply));
    assert.equal(reply.error.code, 'ARGUMENT_INVALID', JSON.stringify(reply));
    const reader = new DatabaseSync(f.profile.dbPath, { readOnly: true });
    let journalMode;
    try { journalMode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { reader.close(); }
    const after = fs.readFileSync(f.profile.dbPath);
    assert.equal(storesOpened, 0, JSON.stringify({ storesOpened, journalMode,
      bytesUnchanged: before.equals(after) }));
    assert.equal(journalMode, 'delete');
    assert.deepEqual(after, before);
  });
}

test('release CLI keeps native text bounds and rejects missing or extra operands without a mutation', async t => {
  const f = fixture(t);
  const task = f.claim(f.create());
  const before = events(f);
  const cases = [
    [{ revision: undefined }, 'ARGUMENT_MISSING'],
    [{ assignment: undefined }, 'ARGUMENT_MISSING'],
    [{ reason: undefined }, 'ARGUMENT_MISSING'],
    [{ next: undefined }, 'ARGUMENT_MISSING'],
    [{ evidence: '' }, 'ARGUMENT_MISSING'],
    [{ reason: ' \n ' }, 'ARGUMENT_INVALID'],
    [{ reason: 'x'.repeat(10001) }, 'ARGUMENT_INVALID'],
    [{ next: 'x'.repeat(10001) }, 'ARGUMENT_INVALID'],
    [{ evidence: 'x'.repeat(10001) }, 'ARGUMENT_INVALID'],
    [{ assignment: 'x'.repeat(201) }, 'ARGUMENT_INVALID'],
    [{ generation: '-1' }, 'ARGUMENT_INVALID'],
    [{ run: 'invented-run' }, 'OPTION_UNKNOWN'],
  ];
  for (const [overrides, code] of cases) {
    const requestId = randomUUID();
    const reply = await f.call(releaseArgs(task, requestId, overrides));
    assert.equal(reply.exitCode, 1, JSON.stringify(reply));
    assert.equal(reply.error.code, code, JSON.stringify(reply));
    assert.equal(f.store.getRequest(requestId), null);
    assert.deepEqual(f.store.getTask(task.id), task);
    assert.deepEqual(events(f), before);
  }
  for (const args of [
    [...releaseArgs(task, randomUUID()), 'extra-task'],
    releaseArgs({ ...task, id: 'x'.repeat(201) }, randomUUID()),
  ]) {
    const reply = await f.call(args);
    assert.equal(reply.error.code, 'ARGUMENT_INVALID');
    assert.deepEqual(f.store.getTask(task.id), task);
    assert.deepEqual(events(f), before);
  }
  const text = '😀'.repeat(5000);
  assert.equal(text.length, 10000);
  const requestId = randomUUID();
  const digest = originalDigest(f, 'release', task, { reason: text, nextAction: text, evidence: text });
  const accepted = await f.call(releaseArgs(task, requestId, { reason: text, next: text, evidence: text }));
  assert.equal(accepted.exitCode, 0, JSON.stringify(accepted));
  assert.equal(f.store.getRequest(requestId).digest, digest);
  assert.equal(events(f).length, before.length + 1);
});

test('release reports its actual committed request when detail output fails and exact recovery does not release twice', async t => {
  const f = fixture(t);
  const task = f.claim(f.create());
  const requestId = randomUUID();
  const args = releaseArgs(task, requestId);
  const details = path.join(f.root, '.nomera-shift', 'details');
  const beforeRelease = events(f);
  fs.symlinkSync(f.root, details, process.platform === 'win32' ? 'junction' : 'dir');
  let reply, receipt, before;
  try {
    const released = await f.call(args);
    assert.equal(released.exitCode, 0, JSON.stringify(released));
    assert.equal(released.replayed, false);
    assert.equal(Object.hasOwn(released, 'detail'), false, 'A fitting receipt needs no detail publication.');
    receipt = f.store.getRequest(requestId);
    assert.ok(receipt);
    assert.equal(f.store.getTask(task.id).assignment, null);
    assert.equal(receipt.result.revision, task.revision + 1);
    before = events(f);
    assert.equal(before.length, beforeRelease.length + 1);
    assert.deepEqual(before.slice(0, -1), beforeRelease);
    // Ordinary historical output publishes the complete retained receipt.
    reply = await f.call(['request', 'show', requestId]);
    assert.deepEqual(events(f), before);
    assert.deepEqual(f.store.getRequest(requestId), receipt);
  } finally { fs.unlinkSync(details); }
  assert.equal(reply.exitCode, 1, JSON.stringify(reply));
  assert.equal(reply.error.code, 'SYMLINK_PATH_REFUSED');
  assert.equal(reply.committed, true);
  assert.equal(reply.requestId, requestId);
  assert.deepEqual(reply.target, receipt.result.target);
  assert.equal(reply.revision, receipt.result.revision);
  assert.equal(reply.eventSeq, receipt.result.eventSeq);
  const recovered = await f.call(['request', 'show', requestId]);
  assert.equal(recovered.exitCode, 0, JSON.stringify(recovered));
  assert.equal(recovered.committed, true);
  assert.equal(recovered.revision, receipt.result.revision);
  assert.deepEqual(recovered.result, receipt.result.result);
  assert.match(recovered.detail, /^details:[0-9a-f-]+$/i);
  const complete = JSON.parse(fs.readFileSync(path.join(details,
    recovered.detail.slice('details:'.length) + '.json'), 'utf8'));
  assert.deepEqual(complete, { ok: true, kind: 'committed-request', asOf: receipt.at, ...receipt.result });
  assert.deepEqual(events(f), before);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  const replay = await f.call(args);
  assert.equal(replay.exitCode, 0, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, receipt.result.eventSeq);
  assert.deepEqual(events(f), before);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
});

test('release retains one actual SQLite commit when Store close fails', async t => {
  const f = fixture(t);
  const task = f.claim(f.create());
  const requestId = randomUUID();
  const args = releaseArgs(task, requestId);
  const before = events(f);
  let closes = 0;
  const reply = await f.call(args, A, {
    openStore(options) {
      const real = openStore(options);
      f.handles.push(real);
      return { ...real, close() {
        closes++;
        real.close();
        throw new Error('Fixture failure after the real SQLite connection closed.');
      } };
    },
  });
  assert.equal(closes, 1);
  assert.equal(reply.exitCode, 1, JSON.stringify(reply));
  assert.equal(reply.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(reply.committed, true);
  assert.equal(reply.requestId, requestId);
  const receipt = f.store.getRequest(requestId);
  assert.ok(receipt);
  assert.equal(receipt.result.revision, task.revision + 1);
  assert.equal(receipt.result.result.state, 'open');
  assert.equal(receipt.result.result.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(f.store.getTask(task.id).assignment, null);
  const after = events(f);
  assert.equal(after.length, before.length + 1);
  const replay = await f.call(args);
  assert.equal(replay.exitCode, 0, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.deepEqual(events(f), after);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
});

test('release help is standalone and preserves canonical observed-generation claims', async t => {
  const help = await runCLI(['task', 'release', '--help'], {
    env: {}, openStore() { assert.fail('help must not open a Store'); },
  });
  assert.equal(help.exitCode, 0, help.output);
  assert.ok(Buffer.byteLength(help.output) <= 2048);
  const value = JSON.parse(help.output);
  assert.equal(value.kind, 'task-release-help');
  assert.match(value.usage, /--revision N --assignment ID/);
  assert.match(value.usage, /--generation N/);
  const f = fixture(t);
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const profileBefore = fs.readFileSync(profileFile);
  const task = f.create();
  const claimRequestId = randomUUID();
  const beforeClaim = events(f);
  const digest = originalDigest(f, 'claim', task, {});
  const accepted = await f.call(['task', 'claim', task.id,
    '--generation', String(task.assignmentGeneration), '--request-id', claimRequestId]);
  assert.equal(accepted.exitCode, 0, JSON.stringify(accepted));
  assert.equal(accepted.ok, true);
  const claimed = f.store.getTask(task.id);
  assert.equal(claimed.assignment.holder.sessionUuid, A.sessionUuid);
  assert.equal(claimed.assignmentGeneration, task.assignmentGeneration + 1);
  const claimReceipt = f.store.getRequest(claimRequestId);
  assert.equal(claimReceipt.digest, digest, 'The observed generation remains in the original canonical request.');
  assert.deepEqual(claimReceipt.result.target, { kind: 'task', id: task.id });
  assert.equal(claimReceipt.result.revision, claimed.revision);
  assert.equal(claimReceipt.result.result.assignmentId, claimed.assignment.id);
  assert.equal(claimReceipt.result.result.assignmentGeneration, claimed.assignmentGeneration);
  const afterClaim = events(f);
  assert.equal(afterClaim.length, beforeClaim.length + 1);
  assert.deepEqual(afterClaim.slice(0, -1), beforeClaim);
  assert.equal(afterClaim.at(-1).action, 'claim');

  const staleTask = f.create();
  const staleRequestId = randomUUID();
  const before = events(f);
  const refused = await f.call(['task', 'claim', staleTask.id,
    '--generation', String(staleTask.assignmentGeneration + 1), '--request-id', staleRequestId]);
  assert.equal(refused.exitCode, 1, JSON.stringify(refused));
  assert.equal(refused.error.code, 'STALE_ASSIGNMENT');
  assert.equal(f.store.getRequest(staleRequestId), null);
  assert.deepEqual(f.store.getTask(staleTask.id), staleTask);
  assert.deepEqual(f.store.getTask(task.id), claimed);
  assert.deepEqual(f.store.getRequest(claimRequestId), claimReceipt);
  assert.deepEqual(events(f), before);
  assert.deepEqual(fs.readFileSync(profileFile), profileBefore);
});


test('CLI release preserves native request keys without trimming or replacing them', async t => {
  for (const [label, requestId] of [
    ['Unicode with spaces', '  key-ø-😀  '],
    ['129 ASCII units', 'r'.repeat(129)],
    ['200 ASCII units', 'r'.repeat(200)],
    ['200 UTF-16 astral units', '😀'.repeat(100)],
  ]) {
    await t.test(label, async t => {
      const f = fixture(t);
      const task = f.claim(f.create());
      const before = events(f);
      let receivedKey;
      const reply = await f.call(releaseArgs(task, requestId), A, {
        openStore(options) {
          const real = openStore(options);
          f.handles.push(real);
          return { ...real, releaseTask(id, input, receivedContext, mutationOptions) {
            receivedKey = receivedContext.requestId;
            return real.releaseTask(id, input, receivedContext, mutationOptions);
          } };
        },
      });
      assert.equal(reply.exitCode, 0, JSON.stringify(reply));
      assert.equal(reply.ok, true);
      assert.equal(reply.requestId, requestId);
      assert.equal(receivedKey, requestId);
      const receipt = f.store.getRequest(requestId);
      assert.equal(receipt.result.requestId, requestId);
      assert.equal(receipt.result.eventSeq, reply.eventSeq);
      assert.equal(f.store.getTask(task.id).assignment, null);
      assert.equal(events(f).length, before.length + 1);
      assert.equal(events(f).at(-1).action, 'release');
    });
  }
});

test('CLI release refuses explicit invalid request keys before Store and generates only an omitted key', async t => {
  const f = fixture(t);
  const task = f.claim(f.create());
  const before = events(f);
  for (const requestId of ['', ' \t ', 'r'.repeat(201), '😀'.repeat(100) + 'x']) {
    const reply = await f.call(releaseArgs(task, requestId), A, {
      openStore() { assert.fail('invalid release request key must be refused before Store'); },
    });
    assert.equal(reply.exitCode, 1, JSON.stringify(reply));
    assert.equal(reply.error.code, 'ARGUMENT_INVALID');
    assert.deepEqual(f.store.getTask(task.id), task);
    assert.deepEqual(events(f), before);
  }
  const generated = await f.call(releaseArgs(task, undefined));
  assert.equal(generated.exitCode, 0, JSON.stringify(generated));
  assert.match(generated.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(f.store.getRequest(generated.requestId).result.eventSeq, generated.eventSeq);
  assert.equal(events(f).length, before.length + 1);
});

test('CLI release refuses identities that cannot retain the bounded recovery reply before Store', async t => {
  const f = fixture(t);
  const task = f.claim(f.create({ id: 't' + '\u0000'.repeat(199) }));
  const requestId = 'r' + '\u0000'.repeat(199);
  const before = events(f);
  const result = await runCLI([...releaseArgs(task, requestId), '--project', f.root,
    '--agent-id', A.sessionUuid, '--agent', A.name], {
    cwd: f.root, env: {},
    openStore() { assert.fail('oversize recovery identities must be refused before Store'); },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 65536);
  const reply = JSON.parse(result.output);
  assert.equal(reply.kind, 'task-operation-control-refusal');
  assert.equal(reply.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
  assert.equal(reply.requestId, requestId);
  assert.equal(reply.taskId, task.id);
  assert.equal(reply.dispatched, false);
  assert.equal(reply.effect, 'absent');
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(f.store.getTask(task.id), task);
  assert.deepEqual(events(f), before);
});
