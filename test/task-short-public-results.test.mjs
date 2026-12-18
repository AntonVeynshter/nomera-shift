import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';

const DAY = 24 * 60 * 60 * 1000;
const HOLDER = { sessionUuid: 'b1000001-1111-4111-8111-111111111111', name: 'Public result producer' };
const REVIEWER = { sessionUuid: 'b1000002-2222-4222-8222-222222222222', name: 'Independent public reviewer' };
const AUTHOR = { sessionUuid: 'b1000003-3333-4333-8333-333333333333', name: 'Public requirement owner' };
const sha = value => createHash('sha256').update(value).digest('hex');
const fence = task => ({ expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration });
const context = (actor, task) => ({ actor, requestId: randomUUID(), ...(task ? fence(task) : {}) });
const input = (task, fields = {}) => ({ taskId: task.id, requestId: randomUUID(), ...fence(task), ...fields });

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-short-public-')));
  const profile = initializeProject(root, { id: 'short-public-results' });
  const settings = taskStoreOptions(profile), connections = [];
  let now = Date.now();
  const factory = options => openStore({ ...options, now: () => now, leaseMs: 3 * DAY });
  const store = factory({ ...settings, initialize: true, authorize: () => true });
  assert.equal(settings.adapter, 'sqlite');
  assert.equal(fs.readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const artifact = 'The exact public review subject.\n';
  fs.writeFileSync(path.join(root, 'artifact.txt'), artifact);
  fs.writeFileSync(path.join(root, 'review.txt'), 'Read the exact source and checked its public result.\n');
  const profilePath = path.join(root, '.nomera-shift', 'profile.json');
  const local = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  local.acceptance = { ...local.acceptance, technicalAcceptance: 'current-holder',
    manualReviewerSessionIds: [REVIEWER.sessionUuid], authorSessionIds: [AUTHOR.sessionUuid] };
  fs.writeFileSync(profilePath, JSON.stringify(local) + '\n');
  const create = () => {
    const id = 'vt-' + randomUUID();
    const receipt = store.createTask({ id, title: 'Keep the actual short public result',
      acceptance: { criterion: { type: 'manual', description: 'Read the declared subject.',
        independentReview: { authors: [HOLDER.sessionUuid],
          subject: { ref: 'artifact.txt', sha256: sha(artifact), revision: 'public-subject-1' } } },
        requiresAuthorAcceptance: true } }, context(HOLDER));
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    store.claimTask(id, {}, context(HOLDER, store.getTask(id)));
    return store.getTask(id);
  };
  t.after(async () => {
    const failures = [];
    for (const close of connections.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    try { store.close(); } catch (error) { failures.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { failures.push(error); }
    assert.equal(fs.existsSync(root), false);
    if (failures.length) throw new AggregateError(failures, 'Public result fixture cleanup failed');
  });
  return { root, settings, store, factory, connections, create,
    advance: milliseconds => { now += milliseconds; },
    cleanupReceipts() {
      const client = createSqliteClient({ ...settings, now: () => now });
      try {
        const outcome = client.call('cleanupReceipts', { maxBatches: 4 });
        assert.equal(outcome.error, null);
        return outcome;
      } finally { client.close(); }
    },
    events: id => store.events({ taskId: id, limit: 1000 }).items };
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Public result MCP fixture timed out')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(f, actor, era, { failClose = false } = {}) {
  let closes = 0;
  const server = createCallerBoundServer({ projectPath: f.root, actor, env: {},
    taskStore: options => {
      const store = f.factory(options);
      if (failClose) {
        const close = store.close;
        store.close = () => { closes++; close(); throw new Error('close failed after actual SQLite commit'); };
      }
      return store;
    } });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair(), frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'short-public-result-test', version: '1' }, { capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}) });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.connections.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  return { closes: () => closes,
    async call(action, args) {
      await bounded(client.callTool({ name: 'shift_tasks_' + action.replaceAll('-', '_'), arguments: args }));
      const frame = frames.findLast(value => value.result?.content);
      assert.ok(frame?.result?.content);
      assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048, JSON.stringify(frame));
      return JSON.parse(frame.result.content[0].text);
    } };
}

async function cli(f, action, args, actor) {
  const argv = ['task', action, args.taskId, '--project', f.root,
    '--agent-id', actor.sessionUuid, '--agent', actor.name];
  const names = { requestId: 'request-id', expectedRevision: 'revision',
    assignmentId: 'assignment', assignmentGeneration: 'generation', renewalNumber: 'renewal-number' };
  for (const [key, value] of Object.entries(args)) {
    if (key === 'taskId') continue;
    if (key === 'verification') { argv.push('--evidence', value.ref); continue; }
    if (key === 'assignmentId' && value === null) { argv.push('--unassigned'); continue; }
    argv.push('--' + (names[key] ?? key), String(value));
  }
  const response = await runCLI(argv, { cwd: f.root, env: {}, openStore: f.factory });
  assert.ok(response.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(response.output) <= 2048, response.output);
  return { ...JSON.parse(response.output), exitCode: response.exitCode };
}

function assertShort(reply, taskId, requestId) {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.requestId, requestId);
  assert.deepEqual(reply.target, { kind: 'task', id: taskId });
  assert.equal(Object.hasOwn(reply, 'task'), false);
  assert.equal(Object.hasOwn(reply, 'request'), false);
  assert.equal(Object.hasOwn(reply.result, 'task'), false);
  assert.equal(typeof reply.result, 'object');
  assert.ok(Number.isSafeInteger(reply.revision));
  assert.ok(reply.revision > 0);
}

for (const era of ['legacy', 'modern']) {
  for (const reviewTransport of ['CLI', 'MCP']) {
    test('public short review, cleanup, finish and author acceptance: ' + reviewTransport + '/' + era,
      { timeout: 30000 }, async t => {
        const f = fixture(t), task = f.create();
        const reviewer = await connect(f, REVIEWER, era);
        const holder = await connect(f, HOLDER, era);
        const author = await connect(f, AUTHOR, era);
        const review = input(task, { decision: 'accepted', artifact: 'review.txt',
          reason: 'Read the exact agreed subject and public behavior.' });
        const before = f.events(task.id).length;
        const fresh = reviewTransport === 'CLI'
          ? await cli(f, 'review', review, REVIEWER) : await reviewer.call('review', review);
        assertShort(fresh, task.id, review.requestId);
        assert.equal(fresh.replayed, false);
        assert.equal(fresh.result.decision, 'accepted');
        const ref = fresh.result.reviewRef;
        assert.equal(ref, 'review:' + review.requestId);
        if (reviewTransport === 'CLI') {
          assert.equal(fresh.reviewRef, ref);
          assert.equal(fresh.reviewDecision, 'accepted');
        }
        assert.equal(f.store.getTask(task.id).currentTechnicalReview.ref, ref);
        assert.equal(f.events(task.id).length, before + 1);
        const saved = f.store.getRequest(review.requestId).result;
        assert.equal(fresh.eventSeq, saved.eventSeq);
        assert.deepEqual(fresh.result, saved.result);
        const replay = await reviewer.call('review', review);
        assertShort(replay, task.id, review.requestId);
        assert.equal(replay.replayed, true);
        assert.equal(replay.eventSeq, saved.eventSeq);
        assert.deepEqual(replay.result, saved.result);
        const unchanged = f.store.getTask(task.id);
        const conflict = await reviewer.call('review', { ...review, reason: 'Different submitted intent.' });
        assert.equal(conflict.ok, false);
        assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
        assert.notEqual(conflict.committed, true);
        assert.deepEqual(f.store.getTask(task.id), unchanged);
        assert.equal(f.events(task.id).length, before + 1);

        f.advance(25 * 60 * 60 * 1000);
        f.cleanupReceipts();
        const evidence = f.store.getRequestEvidence(review.requestId);
        assert.equal(evidence.receipt, null);
        assert.equal(evidence.committed.source, 'event');
        assert.equal(evidence.committed.eventSeq, saved.eventSeq);
        const aged = await reviewer.call('review', review);
        assert.equal(aged.ok, false);
        assert.equal(aged.error.code, 'ALREADY_COMMITTED');
        assert.equal(aged.committed, true);
        assert.equal(aged.effect, 'committed');
        assert.equal(aged.replayed, false);
        assert.equal(aged.requestId, review.requestId);
        assert.equal(aged.taskId, task.id);
        assert.equal(aged.eventSeq, saved.eventSeq);
        assert.equal(aged.currentRevision, f.store.getTask(task.id).revision);
        assert.equal(Object.hasOwn(aged, 'result'), false);
        assert.equal(Object.hasOwn(aged, 'task'), false);
        assert.equal(f.events(task.id).length, before + 1);

        const current = f.store.getTask(task.id);
        assert.ok(Date.parse(current.assignment.expiresAt) > Date.parse(saved.at) + 25 * 60 * 60 * 1000);
        const finish = input(current, { verification: { ref } });
        const finished = reviewTransport === 'CLI'
          ? await cli(f, 'finish', finish, HOLDER) : await holder.call('finish', finish);
        assertShort(finished, task.id, finish.requestId);
        assert.equal(finished.result.state, 'awaiting_author');
        assert.equal(f.store.getTask(task.id).state, 'awaiting_author');
        assert.equal(f.events(task.id).length, before + 2);
        const finishReplay = await holder.call('finish', finish);
        assert.equal(finishReplay.ok, true, JSON.stringify(finishReplay));
        assert.equal(finishReplay.replayed, true);
        assert.equal(finishReplay.eventSeq, finished.eventSeq);
        assert.deepEqual(finishReplay.result, finished.result);
        assert.equal(f.events(task.id).length, before + 2);

        const decision = input(f.store.getTask(task.id), { decision: 'accepted',
          evidence: 'Requirement owner checked the actual accepted artifact.' });
        const accepted = reviewTransport === 'CLI'
          ? await author.call('author-accept', decision) : await cli(f, 'author-accept', decision, AUTHOR);
        assertShort(accepted, task.id, decision.requestId);
        assert.equal(accepted.result.state, 'completed');
        assert.equal(f.store.getTask(task.id).state, 'completed');
        const acceptanceReplay = await author.call('author-accept', decision);
        assert.equal(acceptanceReplay.ok, true, JSON.stringify(acceptanceReplay));
        assert.equal(acceptanceReplay.replayed, true);
        assert.equal(acceptanceReplay.eventSeq, accepted.eventSeq);
        assert.deepEqual(acceptanceReplay.result, accepted.result);
        assert.equal(f.events(task.id).length, before + 3);
        assert.equal(f.store.getTask(task.id).run, null);
        for (const reply of [fresh, replay, finished, finishReplay, accepted, acceptanceReplay]) {
          assert.equal(Object.hasOwn(reply.result, 'grantId'), false);
          assert.equal(Object.hasOwn(reply.result, 'runId'), false);
        }
      });
  }

  test('MCP short eventless renewal replays exactly and remains unknown after cleanup: ' + era,
    { timeout: 20000 }, async t => {
      const f = fixture(t), task = f.create(), holder = await connect(f, HOLDER, era);
      const before = f.events(task.id);
      const renew = input(task, { renewalNumber: task.assignment.renewalNumber,
        progress: 'Checked the actual short receipt.', evidence: 'Original SQLite receipt and task counter.' });
      const result = await holder.call('renew', renew);
      assertShort(result, task.id, renew.requestId);
      assert.equal(result.eventSeq, null);
      assert.equal(result.result.renewalNumber, task.assignment.renewalNumber + 1);
      assert.equal(result.result.expiresAt, f.store.getTask(task.id).assignment.expiresAt);
      const replay = await holder.call('renew', renew);
      assertShort(replay, task.id, renew.requestId);
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.result, result.result);
      assert.equal(replay.eventSeq, null);
      assert.deepEqual(f.events(task.id), before);
      f.advance(25 * 60 * 60 * 1000);
      f.cleanupReceipts();
      assert.deepEqual(f.store.getRequestEvidence(renew.requestId),
        { receipt: null, committed: null, journalChecked: true });
      const unchanged = f.store.getTask(task.id);
      const unknown = await holder.call('renew', renew);
      assert.equal(unknown.ok, false);
      assert.equal(unknown.error.code, 'RENEWAL_CONFLICT');
      assert.equal(unknown.effect, 'unknown');
      assert.notEqual(unknown.committed, true);
      assert.equal(Object.hasOwn(unknown, 'result'), false);
      assert.equal(Object.hasOwn(unknown, 'task'), false);
      assert.deepEqual(f.store.getTask(task.id), unchanged);
      assert.deepEqual(f.events(task.id), before);
      assert.equal(unchanged.run, null);
    });

  test('MCP short review keeps actual commit coordinates through close failure: ' + era,
    { timeout: 20000 }, async t => {
      const f = fixture(t), task = f.create();
      const reviewer = await connect(f, REVIEWER, era, { failClose: true });
      const review = input(task, { decision: 'accepted', artifact: 'review.txt',
        reason: 'One actual independent review before close failure.' });
      const before = f.events(task.id).length;
      const failed = await reviewer.call('review', review);
      const receipt = f.store.getRequest(review.requestId).result;
      assert.equal(failed.ok, false);
      assert.equal(failed.error.code, 'STORE_CLOSE_FAILED');
      assert.equal(failed.committed, true);
      assert.equal(failed.requestId, review.requestId);
      assert.equal(failed.taskId, task.id);
      assert.equal(failed.revision, receipt.revision);
      assert.equal(failed.eventSeq, receipt.eventSeq);
      assert.equal(reviewer.closes(), 1);
      const normal = await connect(f, REVIEWER, era);
      const replay = await normal.call('review', review);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, receipt.eventSeq);
      assert.equal(f.events(task.id).length, before + 1);
      assert.equal(f.store.getTask(task.id).run, null);
    });
}
