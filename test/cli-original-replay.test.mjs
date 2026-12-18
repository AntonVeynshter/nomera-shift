import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, canonicalJSON, StoreError } from '../src/store.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { joinRole } from '../src/role-join.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { isDefiniteTaskRefusal } from '../src/task-operations.mjs';

const DAY = 86400000;
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Original caller' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Later holder' };
const C = { sessionUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Other actor' };
const roles = [{ id: 'critical', criticality: 'critical', capacity: 1 }];
const fences = (actor, task, requestId = randomUUID()) => ({ requestId, actor,
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration });
const hash = request => createHash('sha256').update(canonicalJSON(request)).digest('hex');
const claimArgs = (id, requestId, extra = []) => ['task', 'claim', id, '--request-id', requestId, ...extra];

function fixture(t, roleWork = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-linzatakt-original-replay-'));
  const profile = initializeProject(root, { id: 'original-cli-replay' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  let clock = 2000000000000;
  const trace = [];
  const settings = { ...taskStoreOptions(profile), now: () => clock, leaseMs: 3 * DAY,
    ...(roleWork ? { roles, rolePolicies: { critical: { capacity: 1, criticality: 'critical' } } } : {}) };
  const withStore = fn => {
    const store = openStore({ ...settings, authorize: () => true });
    try { return fn(store); } finally { store.close(); }
  };
  openStore({ ...settings, initialize: true }).close();
  const configure = patch => {
    const current = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    fs.writeFileSync(profileFile, JSON.stringify({ ...current, ...patch,
      policy: { ...current.policy, ...(patch.policy ?? {}) } }));
  };
  if (roleWork) configure({ roles });
  const factory = options => {
    const store = openStore({ ...options, now: () => clock, leaseMs: 3 * DAY }), wrapped = { ...store };
    for (const method of ['getTask', 'getRoleContext', 'claimTask', 'createTask', 'takeoverTask', 'renewTask', 'commentTask']) {
      wrapped[method] = (...args) => {
        trace.push({ method, args: structuredClone(args) });
        return store[method](...args);
      };
    }
    return wrapped;
  };
  const call = async (args, actor = A) => {
    trace.length = 0;
    const result = await runCLI([...args, '--project', root, '--agent-id', actor.sessionUuid, '--agent', actor.name],
      { cwd: root, env: {}, openStore: factory });
    assert.ok(Buffer.byteLength(result.output) <= 2048, result.output);
    return { ...JSON.parse(result.output), exitCode: result.exitCode };
  };
  const native = (operation, input, readOnly = false) => {
    const client = createSqliteClient({ ...settings, readOnly });
    try { return client.call(operation, input); } finally { client.close(); }
  };
  const create = (id, extra = {}) => withStore(store => {
    store.createTask({ id, title: id, acceptance: 'Inspect this private fixture.', ...extra },
      { requestId: randomUUID(), actor: A });
    return store.getTask(id);
  });
  const read = id => withStore(store => store.getTask(id));
  const reassign = (id, to = B) => withStore(store => {
    store.reassignTask(id, { to, reason: 'A later real ownership change.' }, fences(C, store.getTask(id)));
    return store.getTask(id);
  });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    assert.equal(fs.existsSync(root), false);
    t.diagnostic('Removed own fixture: ' + root);
  });
  return { root, profile, settings, trace, withStore, call, configure, create, read, reassign, factory,
    advance: ms => { clock += ms; }, snapshot: () => native('export', undefined, true),
    cleanup: () => { assert.equal(native('cleanupReceipts', { maxBatches: 4 }).error, null); },
    stripOriginalGeneration(seq) {
      const db = new DatabaseSync(settings.dbPath);
      try {
        const event = JSON.parse(db.prepare('SELECT json FROM events WHERE seq = ?').get(seq).json);
        delete event.details.assignmentGenerationBefore;
        db.prepare('UPDATE events SET json = ? WHERE seq = ?').run(JSON.stringify(event), seq);
      } finally { db.close(); }
    },
  };
}
function noCurrentRead(f) {
  assert.equal(f.trace.some(v => v.method === 'getTask' || v.method === 'getRoleContext'), false,
    'Historical fences/selection must not come from a current task or role query.');
}
function knownCommit(value, original, current) {
  assert.equal(value.exitCode, 1, JSON.stringify(value));
  assert.equal(value.error?.code, 'ALREADY_COMMITTED', JSON.stringify(value));
  assert.equal(value.error.details.effect, 'committed');
  assert.equal(value.error.details.committed.digest, original.digest);
  assert.equal(value.error.details.committed.eventSeq, original.eventSeq);
  assert.equal(value.error.details.committed.target.id, original.target.id);
  assert.equal(value.error.details.currentRevision, current.revision);
}

test('omitted claim fences preserve original digest after ownership change and physical receipt removal', async t => {
  const f = fixture(t), task = f.create('claimed'), requestId = randomUUID();
  const first = await f.call(claimArgs(task.id, requestId));
  assert.equal(first.ok, true, JSON.stringify(first));
  const original = f.withStore(store => store.getRequest(requestId).result);
  assert.equal(Object.hasOwn(original, 'request'), false);
  assert.equal(Object.hasOwn(original, 'task'), false);
  assert.equal(original.digest, hash({ projectId: f.profile.projectId, operation: 'claim', targetId: task.id,
    actor: { ...A, role: null }, expectedRevision: task.revision, assignmentId: null, assignmentGeneration: 0, input: {} }));
  const event = f.withStore(store => store.events({ taskId: task.id }).items.find(v => v.seq === original.eventSeq));
  assert.equal(event.details.assignmentGenerationBefore, 0, 'Require the real closed Store scalar prerequisite.');
  const current = f.reassign(task.id), before = f.snapshot();
  const live = await f.call(claimArgs(task.id, requestId));
  assert.equal(live.ok, true, JSON.stringify(live));
  assert.equal(live.replayed, true);
  assert.equal(live.digest, original.digest);
  assert.equal(live.revision, original.revision);
  assert.equal(live.result.assignmentId, original.result.assignmentId);
  noCurrentRead(f); assert.deepEqual(f.snapshot(), before);
  f.advance(DAY + 1); f.cleanup();
  assert.equal(f.withStore(store => store.getRequestEvidence(requestId).receipt), null);
  const expired = f.snapshot();
  knownCommit(await f.call(claimArgs(task.id, requestId)), original, current);
  noCurrentRead(f);
  assert.equal(f.trace.some(v => v.method === 'claimTask'), false);
  assert.deepEqual(f.snapshot(), expired);
});

for (const scenario of [
  { name: 'prepare', extra: () => ['--prepare'] }, { name: 'actor', actor: B },
  { name: 'target', target: 'other' }, { name: 'revision', extra: () => ['--revision', '2'] },
  { name: 'assignment', extra: task => ['--assignment', task.assignment.id] },
  { name: 'generation', extra: () => ['--generation', '1'] },
]) test('expired explicit-false claim rejects changed ' + scenario.name, async t => {
  const f = fixture(t), task = f.create('original'), requestId = randomUUID(); f.create('other');
  const original = f.withStore(store => store.claimTask(task.id, { prepare: false }, fences(A, task, requestId)));
  const assigned = f.read(task.id); f.reassign(task.id); f.advance(DAY + 1); f.cleanup();
  const before = f.snapshot();
  const value = await f.call(claimArgs(scenario.target ?? task.id, requestId, scenario.extra?.(assigned) ?? []), scenario.actor ?? A);
  assert.equal(value.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(value));
  assert.equal(value.ok, false); noCurrentRead(f);
  assert.equal(f.trace.some(v => v.method === 'claimTask'), false);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.withStore(store => store.getRequestEvidence(requestId).committed.digest), original.digest);
});

test('native prepare:false is selected by exact digest rather than rewritten to omitted prepare', async t => {
  const f = fixture(t), task = f.create('explicit-false'), requestId = randomUUID();
  const original = f.withStore(store => store.claimTask(task.id, { prepare: false }, fences(A, task, requestId)));
  const current = f.reassign(task.id), before = f.snapshot();
  const live = await f.call(claimArgs(task.id, requestId));
  assert.equal(live.ok, true, JSON.stringify(live)); assert.equal(live.replayed, true);
  assert.equal(live.digest, original.digest);
  assert.deepEqual(f.trace.find(v => v.method === 'claimTask').args[1], { prepare: false });
  noCurrentRead(f); assert.deepEqual(f.snapshot(), before);
  f.advance(DAY + 1); f.cleanup(); const expired = f.snapshot();
  knownCommit(await f.call(claimArgs(task.id, requestId)), original, current);
  assert.deepEqual(f.snapshot(), expired);
});

test('legacy missing generation refuses omission and accepts the retained explicit original fence', async t => {
  const f = fixture(t), task = f.create('legacy-gap'), requestId = randomUUID();
  const original = f.withStore(store => store.claimTask(task.id, {}, fences(A, task, requestId)));
  const current = f.reassign(task.id); f.advance(DAY + 1); f.cleanup();
  // Reproduce the actual pre-scalar permanent event shape, preserving its digest.
  f.stripOriginalGeneration(original.eventSeq); const before = f.snapshot();
  const refused = await f.call(claimArgs(task.id, requestId));
  assert.equal(refused.error?.code, 'REQUEST_REPLAY_UNAVAILABLE', JSON.stringify(refused));
  assert.equal(refused.error.details.dispatched, false); assert.equal(refused.effect, undefined);
  noCurrentRead(f); assert.equal(f.trace.some(v => v.method === 'claimTask'), false);
  assert.deepEqual(f.snapshot(), before);
  knownCommit(await f.call(claimArgs(task.id, requestId, ['--generation', '0'])), original, current);
  noCurrentRead(f); assert.deepEqual(f.snapshot(), before);
});

test('create retains omitted ID and null digest target after task edits and receipt expiry', async t => {
  const f = fixture(t), requestId = '  create-key-ø-😀  ';
  const args = ['task', 'create', '--title', 'Original title', '--acceptance', 'Inspect original output.', '--request-id', requestId];
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first)); assert.match(first.target.id, /^vt-/);
  const original = f.withStore(store => store.getRequest(requestId).result);
  assert.equal(first.requestId, requestId);
  assert.equal(original.requestId, requestId);
  assert.equal(original.digest, hash({ projectId: f.profile.projectId, operation: 'create', targetId: null,
    actor: { ...A, role: null }, expectedRevision: null, assignmentId: null,
    input: { title: 'Original title', acceptance: { criterion: { type: 'manual', description: 'Inspect original output.' }, requiresAuthorAcceptance: false } } }));
  f.withStore(store => store.editTask(original.target.id, { title: 'Later title' }, fences(A, store.getTask(original.target.id))));
  const current = f.read(original.target.id), before = f.snapshot(), live = await f.call(args);
  assert.equal(live.replayed, true, JSON.stringify(live));
  assert.equal(live.target.id, original.target.id); assert.equal(live.revision, 1);
  noCurrentRead(f); assert.deepEqual(f.snapshot(), before);
  f.advance(DAY + 1); f.cleanup(); const expired = f.snapshot();
  knownCommit(await f.call(args), original, current);
  assert.equal(f.trace.some(v => v.method === 'createTask'), false);
  const changed = await f.call(args.map(v => v === 'Original title' ? 'Changed title' : v));
  assert.equal(changed.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(changed));
  assert.deepEqual(f.snapshot(), expired);
});

for (const continuation of [false, true]) test('role join preserves original target and ' + (continuation ? 'continued' : 'new') + ' assignment', async t => {
  const f = fixture(t, true), task = f.create('role-task', { role: 'critical' });
  if (continuation) assert.equal((await f.call(['role', 'join', '--request-id', randomUUID()])).ok, true);
  const before = f.read(task.id), requestId = randomUUID();
  const first = await f.call(['role', 'join', '--request-id', requestId]);
  assert.equal(first.ok, true, JSON.stringify(first));
  const original = f.withStore(store => store.getRequest(requestId).result);
  assert.equal(original.target.id, task.id); assert.equal(original.result.continued === true, continuation);
  const event = f.withStore(store => store.events({ taskId: task.id }).items.find(v => v.seq === original.eventSeq));
  assert.equal(event.details.assignmentGenerationBefore, before.assignmentGeneration);
  const current = f.reassign(task.id); f.create('new-critical-task', { role: 'critical', priority: 0 });
  f.configure({ roles: [] }); const liveSnapshot = f.snapshot();
  const live = await f.call(['role', 'join', '--request-id', requestId]);
  assert.equal(live.ok, true, JSON.stringify(live)); assert.equal(live.replayed, true);
  assert.equal(live.target.id, task.id); noCurrentRead(f); assert.deepEqual(f.snapshot(), liveSnapshot);
  f.advance(DAY + 1); f.cleanup(); const expired = f.snapshot();
  knownCommit(await f.call(['role', 'join', '--request-id', requestId]), original, current);
  noCurrentRead(f); assert.equal(f.trace.some(v => v.method === 'claimTask'), false);
  assert.deepEqual(f.snapshot(), expired);
  const mismatch = await f.call(['role', 'join', '--request-id', requestId, '--revision', String(before.revision + 1)]);
  assert.equal(mismatch.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(mismatch));
  assert.deepEqual(f.snapshot(), expired);
});

test('role takeover recovers old reason/nextAction without current policy or reselection', async t => {
  const f = fixture(t, true), task = f.create('expired-role', { role: 'critical', nextAction: 'Inspect original run.' });
  f.withStore(store => store.claimTask(task.id, {}, fences(A, task))); f.advance(3 * DAY + 1);
  f.configure({ policy: { allowExpiredAssignmentTakeover: true } });
  const requestId = randomUUID(), first = await f.call(['role', 'join', '--request-id', requestId], B);
  assert.equal(first.ok, true, JSON.stringify(first)); assert.equal(first.operation, 'takeover');
  const original = f.withStore(store => store.getRequest(requestId).result), current = f.reassign(task.id, C);
  f.configure({ roles: [], policy: { allowExpiredAssignmentTakeover: false } });
  f.advance(DAY + 1); f.cleanup(); const snapshot = f.snapshot();
  knownCommit(await f.call(['role', 'join', '--request-id', requestId], B), original, current);
  noCurrentRead(f); assert.equal(f.trace.some(v => v.method === 'takeoverTask'), false);
  assert.deepEqual(f.snapshot(), snapshot);
  const changed = await f.call(['role', 'join', '--request-id', requestId], C);
  assert.equal(changed.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(changed));
  assert.deepEqual(f.snapshot(), snapshot);
});

test('ordinary takeover remains distinct from role-join input after receipt removal', async t => {
  const f = fixture(t, true), task = f.create('ordinary-takeover', { role: 'critical' });
  f.withStore(store => store.claimTask(task.id, {}, fences(A, task))); f.advance(3 * DAY + 1);
  const requestId = randomUUID();
  f.withStore(store => store.takeoverTask(task.id, { reason: 'Explicit transfer.', nextAction: 'Inspect task.' },
    fences(B, store.getTask(task.id), requestId)));
  f.advance(DAY + 1); f.cleanup(); const before = f.snapshot();
  const value = await f.call(['role', 'join', '--request-id', requestId], B);
  assert.equal(value.error?.code, 'REQUEST_ID_REUSED', JSON.stringify(value));
  noCurrentRead(f); assert.equal(f.trace.some(v => v.method === 'takeoverTask'), false);
  assert.deepEqual(f.snapshot(), before);
});

test('supplied renewal ID stays unknown; an actually generated UUID proves definite refusal', async t => {
  const f = fixture(t), task = f.create('renewal');
  f.withStore(store => store.claimTask(task.id, {}, fences(A, task)));
  const beforeRenew = f.read(task.id), requestId = randomUUID();
  const context = { ...fences(A, beforeRenew, requestId), expectedRenewalNumber: 0 };
  f.withStore(store => store.renewTask(task.id, { progress: 'Original checkpoint', evidence: 'fixture:original' }, context));
  f.advance(DAY + 1); f.cleanup();
  assert.equal(f.withStore(store => store.getRequestEvidence(requestId).committed), null);
  const args = ['task', 'renew', task.id, '--revision', String(context.expectedRevision),
    '--assignment', context.assignmentId, '--generation', String(context.assignmentGeneration),
    '--renewal-number', '0', '--progress', 'Original checkpoint', '--evidence', 'fixture:original'];
  const snapshot = f.snapshot(), uncertain = await f.call([...args, '--request-id', requestId]);
  assert.equal(uncertain.error?.code, 'RENEWAL_CONFLICT', JSON.stringify(uncertain));
  assert.equal(uncertain.error.details.indeterminate, true); assert.equal(uncertain.error.details.effect, 'unknown');
  assert.notEqual(uncertain.effect, 'absent');
  assert.equal(f.trace.find(v => v.method === 'renewTask').args[3].outcomeContext, undefined);
  noCurrentRead(f); assert.deepEqual(f.snapshot(), snapshot);
  const fresh = await f.call(args);
  assert.equal(fresh.error?.code, 'RENEWAL_CONFLICT', JSON.stringify(fresh));
  assert.equal(fresh.effect, 'absent'); assert.notEqual(fresh.error.details.indeterminate, true);
  assert.match(fresh.requestId, /^[0-9a-f-]{36}$/); assert.notEqual(fresh.requestId, requestId);
  assert.deepEqual(f.trace.find(v => v.method === 'renewTask').args[3].outcomeContext, { priorDispatch: 'none' });
  noCurrentRead(f); assert.deepEqual(f.snapshot(), snapshot);
  const missing = await f.call(['task', 'renew', task.id, '--request-id', randomUUID(),
    '--renewal-number', '0', '--progress', 'Original checkpoint', '--evidence', 'fixture:original']);
  assert.equal(missing.error?.code, 'REQUEST_REPLAY_UNAVAILABLE', JSON.stringify(missing));
  noCurrentRead(f); assert.equal(f.trace.some(v => v.method === 'renewTask'), false);
  assert.deepEqual(f.snapshot(), snapshot);
});

test('shared refusal classifier retains indeterminate veto and never marks known completion absent', () => {
  assert.equal(isDefiniteTaskRefusal({ name: 'StoreError', code: 'RENEWAL_CONFLICT', details: {} }), true);
  assert.equal(isDefiniteTaskRefusal({ name: 'StoreError', code: 'RENEWAL_CONFLICT', details: { indeterminate: true } }), false);
  assert.equal(isDefiniteTaskRefusal({ name: 'StoreError', code: 'ALREADY_COMMITTED', details: { effect: 'committed' } }), false);
});

test('legacy comment with missing generation refuses omission and accepts the explicit original fence', async t => {
  const f = fixture(t), task = f.create('comment'), requestId = randomUUID();
  const original = f.withStore(store => store.commentTask(task.id,
    { text: 'Original text', kind: 'note' }, fences(A, task, requestId)));
  // Keep the real pre-scalar history gap when newer producers retain this field.
  f.stripOriginalGeneration(original.eventSeq);
  const snapshot = f.snapshot();
  const value = await f.call(['task', 'comment', task.id, '--text', 'Original text', '--request-id', requestId]);
  assert.equal(value.error?.code, 'REQUEST_REPLAY_UNAVAILABLE', JSON.stringify(value));
  assert.equal(value.error.details.dispatched, false); noCurrentRead(f);
  assert.equal(f.trace.some(v => v.method === 'commentTask'), false);
  assert.deepEqual(f.snapshot(), snapshot);
  const supplied = await f.call(['task', 'comment', task.id, '--text', 'Original text',
    '--request-id', requestId, '--generation', String(task.assignmentGeneration)]);
  assert.equal(supplied.ok, true, JSON.stringify(supplied));
  assert.equal(supplied.replayed, true); assert.equal(supplied.digest, original.digest);
  noCurrentRead(f); assert.deepEqual(f.snapshot(), snapshot);
});

test('caller-bound role join without CLI UUID generation does not invent fresh provenance', t => {
  const f = fixture(t, true), task = f.create('caller-role', { role: 'critical' });
  let options;
  f.withStore(store => {
    const wrapped = { ...store, claimTask: (...args) => { options = args[3]; return store.claimTask(...args); } };
    const value = joinRole(wrapped, { ...f.profile, roles }, { requestId: randomUUID() }, A,
      { operationContext: createExecutionContext() });
    assert.equal(value.outcome.result.target.id, task.id);
  });
  assert.equal(options.outcomeContext, undefined);
});

function assertMatchedReadFailure(value, original) {
  assert.equal(value.ok, false, JSON.stringify(value));
  assert.equal(value.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
  assert.equal(value.error.causeCode, 'REPLAY_LOOKUP_CONTROL');
  assert.equal(value.committed, true);
  assert.equal(value.effect, 'committed');
  assert.equal(value.replayed, false);
  assert.equal(value.retryable, false);
  assert.notEqual(value.dispatched, true, 'A matched historical read is not a new dispatch.');
  assert.equal(value.requestId, original.requestId);
  assert.equal(value.taskId, original.target.id);
  assert.equal(value.revision, original.revision);
  assert.equal(value.eventSeq, original.eventSeq);
  assert.equal(value.currentRevision, null);
  assert.equal(value.cleanupFailed, true);
  assert.equal(value.error.details.committed.digest, original.digest);
  assert.equal(Object.hasOwn(value, 'task'), false);
  assert.equal(Object.hasOwn(value, 'result'), false);
}

test('matched expired CLI role join retains native proof when the follow-up read and close fail', async t => {
  const f = fixture(t, true), task = f.create('role-read-failure', { role: 'critical' });
  const requestId = randomUUID();
  assert.equal((await f.call(['role', 'join', '--request-id', requestId])).ok, true);
  const original = f.withStore(store => store.getRequest(requestId).result);
  f.reassign(task.id);
  f.advance(DAY + 1); f.cleanup();
  const saved = f.snapshot();
  f.trace.length = 0;
  let lookups = 0, closes = 0;
  const response = await runCLI(['role', 'join', '--request-id', requestId,
    '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name], {
    cwd: f.root, env: {},
    openStore(options) {
      const native = f.factory(options);
      return {
        ...native,
        getRequest(id, control) {
          lookups++;
          assert.equal(id, requestId);
          assert.deepEqual(control, { expectedDigest: original.digest });
          throw new StoreError('REPLAY_LOOKUP_CONTROL', 'Original post-match read control.');
        },
        close() { native.close(); closes++; throw new StoreError('REPLAY_CLOSE_CONTROL', 'Original close control.'); },
      };
    },
  });
  assert.equal(response.exitCode, 1);
  assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
  assertMatchedReadFailure(JSON.parse(response.output), original);
  assert.deepEqual([lookups, closes], [1, 1]);
  noCurrentRead(f);
  assert.equal(f.trace.some(v => v.method === 'claimTask' || v.method === 'takeoverTask'), false);
  assert.deepEqual(f.snapshot(), saved);
});

async function roleReplaySession(f, era, actor, taskStore) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair(), frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'matched-role-replay', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const server = createCallerBoundServer({ projectPath: f.root, actor, env: {}, taskStore,
    taskDetailWriter() { throw new Error('A retained fingerprint must not publish a replacement detail.'); } });
  const serving = await serveStdio(() => server, { transport: serverWire });
  const close = async () => {
    const closed = await Promise.allSettled([client.close(), serving.close()]);
    for (const result of closed) assert.equal(result.status, 'fulfilled', String(result.reason));
  };
  try { await client.connect(wire); assert.equal(client.getProtocolEra(), era); }
  catch (error) { await close(); throw error; }
  return { close, async call(input) {
    const start = frames.length;
    await client.callTool({ name: 'shift_roles_join', arguments: input });
    const frame = frames.slice(start).findLast(value => value.result?.content);
    assert.ok(frame?.result?.content);
    assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8') <= 2048);
    return JSON.parse(frame.result.content[0].text);
  } };
}

for (const era of ['legacy', 'modern']) {
  test('matched expired role join keeps proof and rejects marker-only actor match: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t, true), task = f.create('role-sdk-replay-' + era, { role: 'critical' });
      const requestId = randomUUID();
      assert.equal((await f.call(['role', 'join', '--request-id', requestId])).ok, true);
      const original = f.withStore(store => store.getRequest(requestId).result), current = f.reassign(task.id);
      f.advance(DAY + 1); f.cleanup();
      const saved = f.snapshot();
      let failRead = false, lookups = 0, closes = 0;
      const factory = options => {
        const native = f.factory(options);
        return {
          ...native,
          getRequest(id, control) {
            lookups++;
            assert.equal(id, requestId);
            assert.deepEqual(control, { expectedDigest: original.digest });
            if (failRead) throw new StoreError('REPLAY_LOOKUP_CONTROL', 'Original post-match read control.');
            return native.getRequest(id, control);
          },
          close() {
            native.close(); closes++;
            if (failRead) throw new StoreError('REPLAY_CLOSE_CONTROL', 'Original close control.');
          },
        };
      };
      const session = await roleReplaySession(f, era, A, factory);
      let changed;
      try {
        changed = await roleReplaySession(f, era, { ...A, name: 'Changed original actor name' }, factory);
        f.trace.length = 0;
        const expired = await session.call({ requestId });
        assert.equal(expired.error.code, 'ALREADY_COMMITTED');
        assert.equal(expired.committed, true);
        assert.equal(expired.taskId, original.target.id);
        assert.equal(expired.revision, original.revision);
        assert.equal(expired.eventSeq, original.eventSeq);
        assert.equal(expired.currentRevision, current.revision);
        assert.equal(expired.retryable, false);
        assert.notEqual(expired.dispatched, true);
        failRead = true; lookups = 0; closes = 0;
        assertMatchedReadFailure(await session.call({ requestId }), original);
        assert.deepEqual([lookups, closes], [1, 1]);
        lookups = 0;
        const refusal = await changed.call({ requestId });
        assert.equal(refusal.error.code, 'REQUEST_ID_CONFLICT');
        assert.notEqual(refusal.committed, true);
        assert.equal(lookups, 0, 'The marker proof must not notify or reach the post-match read.');
        noCurrentRead(f);
        assert.equal(f.trace.some(v => v.method === 'claimTask' || v.method === 'takeoverTask'), false);
        assert.deepEqual(f.snapshot(), saved);
      } finally {
        const closed = await Promise.allSettled([session.close(), ...(changed ? [changed.close()] : [])]);
        for (const result of closed) assert.equal(result.status, 'fulfilled', String(result.reason));
      }
    });
}

test('create with the largest escaped request key retains native ID generation and exact replay', async t => {
  const f = fixture(t), requestId = 'r' + '\u0000'.repeat(199);
  const args = ['task', 'create', '--title', 'Escaped-key create', '--acceptance', 'Inspect native identity.',
    '--request-id', requestId];
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.requestId, requestId);
  const recorded = f.withStore(store => store.getRequest(requestId));
  assert.match(recorded.result.target.id, /^vt-[0-9a-f-]{36}$/);
  const nativeInput = f.trace.find(item => item.method === 'createTask').args[0];
  assert.equal(Object.hasOwn(nativeInput, 'id'), false);
  assert.equal(recorded.digest, hash({ projectId: f.profile.projectId, operation: 'create', targetId: null,
    actor: { ...A, role: null }, expectedRevision: null, assignmentId: null,
    input: nativeInput }));
  assert.equal(recorded.result.requestId, requestId);
  const before = f.snapshot();
  const replay = await f.call(args);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.requestId, requestId);
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, recorded.result.eventSeq);
  assert.deepEqual(f.snapshot(), before);
});
