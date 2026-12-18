import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, StoreError } from '../src/store.mjs';
import { importStore } from '../src/sqlite-import.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { ShiftError } from '../src/errors.mjs';

const actor = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Definite refusal caller' };
const methods = new Set(['editTask', 'reopenTask', 'finishTask', 'reviewTask', 'releaseTask', 'markQuestionRead']);
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
const context = task => ({ actor, requestId: randomUUID(), ...(task ? {
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration,
} : {}) });
const operand = (task, extra = {}) => ({
  taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration, ...extra,
});
const verifyOperand = (task, extra = {}) => ({
  taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
  assignmentId: task.assignment.id, ...extra,
});

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-mcp-definite-refusal-')));
  const profile = initializeProject(root, { id: 'mcp-definite-refusal', artifactRoots: ['.'] });
  const settings = taskStoreOptions(profile);
  assert.equal(settings.adapter, 'sqlite');
  const store = openStore({ ...settings, initialize: true, authorize: () => true });
  const cleanup = [], content = Buffer.from('Exact owned fixture evidence.\n');
  fs.writeFileSync(path.join(root, 'artifact.txt'), content);
  const criterion = { type: 'sha256', artifact: 'artifact.txt',
    expectedSha256: createHash('sha256').update(content).digest('hex') };
  const create = (selected = criterion, held = true) => {
    const created = store.createTask({ id: randomUUID(), title: 'One bounded service refusal',
      acceptance: { criterion: selected } }, context());
    let task = store.getTask(created.target.id);
    assert.equal(task.revision, created.revision);
    if (held) {
      const claim = store.claimTask(task.id, {}, context(task));
      assert.equal(claim.target.id, task.id);
      task = store.getTask(task.id);
      assert.equal(task.revision, claim.revision);
      assert.equal(task.assignment.id, claim.result.assignmentId);
    }
    return task;
  };
  const proofs = () => {
    const directory = path.join(root, '.nomera-shift', 'verifications');
    return fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort() : [];
  };
  const snapshot = taskId => ({ task: store.getTask(taskId), events: store.events({ limit: 1000 }).items, proofs: proofs() });
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  return { root, store, create, snapshot, proofs, cleanup };
}

function importedHistoryFixture(t, change) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-mcp-legacy-history-')));
  const cleanup = [], now = () => Date.parse('2026-12-10T15:30:00.000Z');
  let store;
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      store?.close();
      fs.rmSync(root, { recursive: true, force: true });
      assert.equal(fs.existsSync(root), false);
    }
  });
  const data = JSON.parse(fs.readFileSync(new URL('./fixtures/beads-export-v1.json', import.meta.url), 'utf8'));
  const task = data.tasks.find(row => row.task.id === 'fixture-legacy-task-a').task;
  change(task);
  const profile = initializeProject(root, { id: data.projectId, artifactRoots: ['.'] });
  const settings = taskStoreOptions(profile);
  assert.equal(settings.adapter, 'sqlite');
  assert.deepEqual(importStore({ ...settings, data }), { projectId: data.projectId, imported: true });
  store = openStore({ ...settings, now });
  const snapshot = () => {
    const client = createSqliteClient({ ...settings, readOnly: true });
    try { return client.call('export'); } finally { client.close(); }
  };
  const { sessionUuid, name } = task.assignment.holder;
  return { root, store, task: store.getTask(task.id), actor: { sessionUuid, name }, now, cleanup, snapshot };
}

async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Definite refusal MCP fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}

async function connect(f, { afterResult, closeFailure, renderFailure } = {}) {
  const counts = { opens: 0, closes: 0, dispatches: 0 };
  const server = createCallerBoundServer({ projectPath: f.root, actor: f.actor ?? actor, env: {},
    taskStore(options) {
      counts.opens += 1;
      const store = openStore({ ...options, ...(f.now ? { now: f.now } : {}) });
      return new Proxy(store, { get(target, key) {
        if (key === 'close') return () => {
          counts.closes += 1;
          target.close();
          if (closeFailure) throw closeFailure();
        };
        if (methods.has(key)) return (...args) => {
          counts.dispatches += 1;
          const result = target[key](...args);
          if (afterResult) afterResult(key, result);
          return result;
        };
        return target[key];
      } });
    },
    ...(renderFailure ? { taskDetailWriter() { throw renderFailure(); } } : {}),
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'definite-refusal-test', version: '1' },
    { capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), 'modern');
  return { counts, async call(operation, input) {
    const before = frames.length;
    await bounded(client.callTool({ name: 'shift_tasks_' + operation.replaceAll('-', '_'), arguments: input }));
    const frame = frames.slice(before).findLast(value => value.result?.content);
    assert.ok(frame?.result?.content, JSON.stringify(frames.slice(before)));
    assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
    assert.equal(frame.result.resultType, 'complete');
    const value = JSON.parse(frame.result.content[0].text);
    assert.equal(Boolean(frame.result.isError), value.ok === false);
    return value;
  } };
}

function absent(value, input, code) {
  assert.equal(value.ok, false, JSON.stringify(value));
  assert.equal(value.error.code, code, JSON.stringify(value));
  assert.equal(value.dispatched, true, 'The actual service was entered before its definite refusal.');
  assert.equal(value.effect, 'absent');
  assert.equal(value.taskId, input.taskId);
  assert.equal(value.requestId, input.requestId);
  for (const key of ['committed', 'replayed', 'eventSeq', 'verificationRef', 'runId', 'receiptRef', 'observationRef'])
    assert.equal(Object.hasOwn(value, key), false, key);
}

function unchanged(f, task, input, before) {
  assert.deepEqual(f.snapshot(task.id), before);
  assert.equal(f.store.getRequest(input.requestId), null);
}

for (const operation of ['finish', 'question-read']) {
  test('MCP reports real imported history refusal as absent: ' + operation, async t => {
    const questionId = 'retained-question';
    const f = importedHistoryFixture(t, task => {
      if (operation === 'finish') task.comments.push(null);
      else task.comments = [{
        id: questionId, kind: 'question', text: 'Was the retained result checked?',
        author: structuredClone(task.assignment.holder), createdAt: '2026-12-10T15:29:00.000Z',
        readBy: null, resolved: false, resolution: null,
      }];
    });
    const session = await connect(f);
    const input = operand(f.task, operation === 'finish'
      ? { verification: { ref: 'verification:' + randomUUID() } } : { questionId });
    const before = f.snapshot();
    const result = await session.call(operation, input);
    unchanged(f, f.task, input, before);
    assert.deepEqual(session.counts, { opens: 1, closes: 1, dispatches: 1 });
    absent(result, input, 'HISTORY_FIELD_UNAVAILABLE');
  });
}

test('MCP reports actual NOT_REOPENABLE before a native task write as absent', async t => {
  const f = fixture(t), task = f.create(undefined, false), session = await connect(f);
  const input = operand(task, { reason: 'Still open; no reopening transition exists.' });
  const before = f.snapshot(task.id);
  const result = await session.call('reopen', input);
  unchanged(f, task, input, before);
  assert.deepEqual(session.counts, { opens: 1, closes: 1, dispatches: 1 });
  absent(result, input, 'NOT_REOPENABLE');
});

test('MCP finish reports an actually inconsistent stored verification as absent', async t => {
  const f = fixture(t), task = f.create(), session = await connect(f);
  const verified = await session.call('verify', verifyOperand(task));
  assert.equal(verified.ok, true, JSON.stringify(verified));
  const file = path.join(f.root, '.nomera-shift', 'verifications', verified.verificationRef.slice('verification:'.length) + '.json');
  const record = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...record, ref: 'verification:' + randomUUID() }) + '\n');
  const input = operand(task, { verification: { ref: verified.verificationRef } });
  const before = f.snapshot(task.id);
  const result = await session.call('finish', input);
  unchanged(f, task, input, before);
  assert.deepEqual(session.counts, { opens: 2, closes: 2, dispatches: 1 });
  absent(result, input, 'VERIFICATION_RECORD_INVALID');
});

test('MCP review rejects a real SHA criterion before recording any review', async t => {
  const f = fixture(t), task = f.create();
  const file = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(file));
  profile.acceptance.manualReviewerSessionIds = [actor.sessionUuid];
  fs.writeFileSync(file, JSON.stringify(profile) + '\n');
  const session = await connect(f);
  const input = operand(task, { decision: 'accepted', artifact: 'artifact.txt', reason: 'A SHA criterion is not a manual review.' });
  const before = f.snapshot(task.id);
  const result = await session.call('review', input);
  unchanged(f, task, input, before);
  assert.deepEqual(session.counts, { opens: 1, closes: 1, dispatches: 1 });
  absent(result, input, 'UNSUPPORTED_CRITERION');
});

test('MCP release reports the actual stale generation refusal before commit', async t => {
  const f = fixture(t), task = f.create(), session = await connect(f);
  const input = operand(task, { assignmentGeneration: task.assignmentGeneration + 1,
    reason: 'Stale observed fence.', next: 'Reconcile the current assignment.' });
  const before = f.snapshot(task.id);
  const result = await session.call('release', input);
  unchanged(f, task, input, before);
  assert.deepEqual(session.counts, { opens: 1, closes: 1, dispatches: 1 });
  absent(result, input, 'STALE_ASSIGNMENT');
});

for (const failure of ['assignment', 'criterion', 'revision', 'holder', 'hash']) test('MCP verify definite pre-publication refusal: ' + failure, async t => {
  const f = fixture(t), task = failure === 'criterion' ? f.create('Inspect manually.') : f.create(undefined, failure !== 'holder');
  const session = await connect(f);
  const input = failure === 'holder'
    ? { taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision }
    : verifyOperand(task, failure === 'assignment' ? { assignmentId: 'old-assignment' }
      : failure === 'revision' ? { expectedRevision: task.revision + 1 } : {});
  if (failure === 'hash') fs.writeFileSync(path.join(f.root, 'artifact.txt'), 'Different evidence.\n');
  const before = f.snapshot(task.id);
  const result = await session.call('verify', input);
  unchanged(f, task, input, before);
  assert.deepEqual(session.counts, { opens: 1, closes: 1, dispatches: 0 });
  assert.equal(result.requestRecorded, false);
  absent(result, input, { assignment: 'STALE_ASSIGNMENT', criterion: 'UNSUPPORTED_CRITERION',
    revision: 'REVISION_CONFLICT', holder: 'NOT_CURRENT_HOLDER', hash: 'ARTIFACT_HASH_MISMATCH' }[failure]);
  if (failure === 'hash') assert.equal(fs.readFileSync(path.join(f.root, 'artifact.txt'), 'utf8'), 'Different evidence.\n');
});

test('MCP does not turn lookalike error fields after real commits into definite refusal evidence', async t => {
  const f = fixture(t), initial = f.create();
  let code, name;
  const session = await connect(f, { afterResult() {
    throw Object.assign(new Error('The actual response was lost after Store returned.'), {
      name, code, effect: 'absent', details: { committed: false },
    });
  } });
  const requests = [];
  const codes = ['NOT_REOPENABLE', 'VERIFICATION_RECORD_INVALID', 'UNSUPPORTED_CRITERION',
    'STALE_ASSIGNMENT', 'NOT_CURRENT_HOLDER', 'REVISION_CONFLICT', 'ARTIFACT_HASH_MISMATCH',
    'DEPLOYMENT_FILES_MISMATCH', 'DEPLOYMENT_BINDING_MISMATCH', 'ROLE_NOT_FOUND', 'ROLE_NOT_CONFIGURED',
    'INVALID_ROLE_REGISTRY', 'HISTORY_FIELD_UNAVAILABLE'];
  for (name of ['Error', 'StoreError', 'ShiftError', 'RoleError']) for (code of codes) {
    const task = f.store.getTask(initial.id);
    const input = operand(task, { changes: { title: 'Real committed edit ' + name + ' ' + code } });
    const result = await session.call('edit', input);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'MCP_TASK_OPERATION_FAILED');
    assert.equal(result.dispatched, true);
    assert.equal(result.effect, 'unknown');
    assert.equal(Object.hasOwn(result, 'committed'), false);
    const receipt = f.store.getRequest(input.requestId);
    assert.equal(receipt.operation, 'edit');
    assert.equal(receipt.result.target.id, task.id);
    assert.equal(receipt.result.revision, task.revision + 1);
    const committed = f.store.getTask(task.id);
    assert.equal(committed.revision, receipt.result.revision);
    assert.equal(committed.title, input.changes.title);
    requests.push(input);
  }
  assert.deepEqual(session.counts, { opens: requests.length, closes: requests.length, dispatches: requests.length });
  const before = f.snapshot(initial.id), replay = await connect(f);
  for (const input of requests) {
    const result = await replay.call('edit', input);
    assert.equal(result.ok, true);
    assert.equal(result.committed, true);
    assert.equal(result.replayed, true);
    assert.equal(result.eventSeq, f.store.getRequest(input.requestId).result.eventSeq);
  }
  assert.deepEqual(f.snapshot(initial.id), before);
});

for (const [renderCode, closeCode, TypedError] of [
  ['STALE_ASSIGNMENT', 'NOT_REOPENABLE', ShiftError],
  ['ROLE_NOT_FOUND', 'ROLE_NOT_FOUND', StoreError],
  ['ROLE_NOT_CONFIGURED', 'ROLE_NOT_CONFIGURED', StoreError],
]) test('MCP preserves known committed and historical receipts after typed late errors: ' + renderCode, async t => {
  const f = fixture(t), task = f.create();
  const input = operand(task, { changes: { title: 'One actual result before rendering failed.' } });
  const session = await connect(f, { renderFailure: () => new TypedError(renderCode, 'Late rendering, not a service refusal.') });
  const result = await session.call('edit', input);
  const receipt = f.store.getRequest(input.requestId);
  assert.equal(result.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
  assert.equal(result.error.causeCode, renderCode);
  assert.equal(result.committed, true);
  assert.equal(result.replayed, false);
  assert.equal(result.eventSeq, receipt.result.eventSeq);
  assert.equal(Object.hasOwn(result, 'effect'), false);
  const before = f.snapshot(task.id);
  const replay = await connect(f, { closeFailure: () => new TypedError(closeCode, 'Late close, not a service refusal.') });
  const historical = await replay.call('edit', input);
  assert.equal(historical.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(historical.committed, true);
  assert.equal(historical.replayed, true);
  assert.equal(historical.eventSeq, receipt.result.eventSeq);
  assert.equal(Object.hasOwn(historical, 'effect'), false);
  assert.deepEqual(f.snapshot(task.id), before);
  assert.deepEqual(session.counts, { opens: 1, closes: 1, dispatches: 1 });
  assert.deepEqual(replay.counts, { opens: 1, closes: 1, dispatches: 1 });
});

for (const code of ['UNSUPPORTED_CRITERION', 'NOT_CURRENT_HOLDER', 'REVISION_CONFLICT',
  'ARTIFACT_HASH_MISMATCH', 'DEPLOYMENT_FILES_MISMATCH', 'DEPLOYMENT_BINDING_MISMATCH'])
test('MCP preserves a real published proof after a typed formatter error: ' + code, async t => {
  const f = fixture(t), task = f.create(), input = verifyOperand(task);
  const session = await connect(f, { renderFailure: () => new ShiftError(code, 'Late formatting after a real proof.') });
  const before = f.store.events({ limit: 1000 }).items;
  const result = await session.call('verify', input);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, code);
  assert.equal(result.requestRecorded, false);
  assert.equal(Object.hasOwn(result, 'effect'), false);
  assert.match(result.verificationRef, /^verification:[0-9a-f-]{36}$/);
  assert.equal(f.proofs().length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(f.root, '.nomera-shift', 'verifications',
    result.verificationRef.slice('verification:'.length) + '.json')));
  assert.equal(record.ref, result.verificationRef);
  assert.equal(record.taskId, task.id);
  assert.equal(record.taskRevision, task.revision);
  assert.equal(record.actorSessionId, actor.sessionUuid);
  assert.equal(f.store.getRequest(input.requestId), null);
  assert.deepEqual(f.store.getTask(task.id), task);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
});

for (const transport of ['CLI', 'MCP']) {
  test(transport + ' edit reports an empty manual criterion as a definite refusal', async t => {
    const f = fixture(t), task = f.create(undefined, false);
    const input = operand(task, { changes: { criterion: { type: 'manual', description: '' } } });
    const before = f.snapshot(task.id);
    let result;
    if (transport === 'MCP') {
      const session = await connect(f);
      result = await session.call('edit', input);
      assert.deepEqual(session.counts, { opens: 1, closes: 1, dispatches: 1 });
    } else {
      const reply = await runCLI(['task', 'edit', task.id, '--project', f.root,
        '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', input.requestId,
        '--revision', String(input.expectedRevision), '--unassigned',
        '--generation', String(input.assignmentGeneration), '--changes', JSON.stringify(input.changes)],
        { cwd: f.root, env: {} });
      assert.equal(reply.exitCode, 1);
      result = JSON.parse(reply.output);
    }
    unchanged(f, task, input, before);
    absent(result, input, 'INVALID_MANUAL_CRITERION');
  });
}

for (const transport of ['CLI', 'MCP']) {
  test(transport + ' edit reports a malformed independent-review policy as a definite refusal', async t => {
    const f = fixture(t), task = f.create(undefined, false);
    const input = operand(task, { changes: { criterion: {
      type: 'manual', description: 'Review the completed work.', independentReview: { authors: [] },
    } } });
    const before = f.snapshot(task.id);
    let result;
    if (transport === 'MCP') {
      const session = await connect(f);
      result = await session.call('edit', input);
      assert.deepEqual(session.counts, { opens: 1, closes: 1, dispatches: 1 });
    } else {
      const reply = await runCLI(['task', 'edit', task.id, '--project', f.root,
        '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', input.requestId,
        '--revision', String(input.expectedRevision), '--unassigned',
        '--generation', String(input.assignmentGeneration), '--changes', JSON.stringify(input.changes)],
        { cwd: f.root, env: {} });
      assert.equal(reply.exitCode, 1);
      result = JSON.parse(reply.output);
    }
    unchanged(f, task, input, before);
    absent(result, input, 'INVALID_INDEPENDENT_REVIEW');
  });
}
