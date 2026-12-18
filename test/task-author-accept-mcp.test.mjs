import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const TOOL = 'shift_tasks_author_accept';
const HOLDER = { sessionUuid: 'aa010001-1111-4111-8111-111111111111', name: 'Artifact producer' };
const AUTHOR = { sessionUuid: 'aa010002-2222-4222-8222-222222222222', name: 'Requirement owner' };

// The expected request is supplied by the test, not reconstructed from today's task.
// canonicalJSON is the existing Store serializer; this oracle checks its native digest.
function nativeReceipt(store, requestId, expectedRequest, expectedResult) {
  const receipt = store.getRequest(requestId);
  assert.ok(receipt);
  const original = receipt.result;
  const digest = createHash('sha256').update(canonicalJSON(expectedRequest)).digest('hex');
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.digest, digest);
  assert.equal(receipt.operation, expectedRequest.operation);
  assert.equal(Object.hasOwn(receipt, 'request'), false, 'Short receipts do not retain original request bodies.');
  assert.equal(original.requestId, requestId);
  assert.equal(original.digest, digest);
  assert.equal(original.operation, expectedRequest.operation);
  assert.equal(original.projectId, expectedRequest.projectId);
  assert.equal(original.actorId, expectedRequest.actor.sessionUuid);
  assert.deepEqual(original.target, { kind: 'task', id: expectedRequest.targetId });
  assert.equal(original.revision, expectedRequest.expectedRevision + 1);
  assert.ok(Number.isSafeInteger(original.eventSeq) && original.eventSeq > 0);
  assert.equal(receipt.at, original.at);
  assert.equal(receipt.expiresAt, original.expiresAt);
  assert.equal(Date.parse(original.expiresAt) - Date.parse(original.at), 24 * 60 * 60 * 1000);
  assert.equal(Object.hasOwn(original, 'task'), false);
  assert.equal(Object.hasOwn(original, 'request'), false);
  if (expectedResult !== undefined) assert.deepEqual(original.result, expectedResult);
  return receipt;
}

function shortReply(reply, original, replayed) {
  assert.equal(reply.requestId, original.requestId);
  assert.equal(reply.taskId, original.target.id);
  assert.equal(reply.revision, original.revision);
  assert.equal(reply.eventSeq, original.eventSeq);
  assert.equal(reply.committed, true);
  assert.equal(reply.replayed, replayed);
  for (const key of ['digest', 'operation', 'actorId', 'projectId', 'target', 'at', 'expiresAt', 'result']) {
    assert.deepEqual(reply[key], original[key], 'Reply preserves original short receipt field ' + key);
  }
  assert.equal(Object.hasOwn(reply, 'task'), false, 'The reply must not invent a historical full task.');
  assert.equal(Object.hasOwn(reply, 'request'), false);
}

for (const era of ['legacy', 'modern']) test(
  'MCP author acceptance uses real SHA completion, author authority and historical replay: ' + era,
  { timeout: 15000 }, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-author-mcp-')));
    const profile = initializeProject(root, { id: 'author-accept-mcp' });
    const settings = taskStoreOptions(profile);
    assert.equal(settings.adapter, 'sqlite', 'Exercise the current native SQLite authority.');
    const store = openStore({ ...settings, initialize: true });
    assert.equal(fs.readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
    const artifact = path.join(root, 'artifact.txt');
    fs.writeFileSync(artifact, 'Verified requirement-owner artifact: ' + era + '\n');
    const sha256 = createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
    let client, serving;
    t.after(async () => {
      const closed = await Promise.allSettled([
        ...(client ? [client.close()] : []), ...(serving ? [serving.close()] : []),
      ]);
      try { store.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      for (const result of closed) assert.equal(result.status, 'fulfilled', String(result.reason));
    });
    const cli = async args => {
      const result = await runCLI([...args, '--project', root], {
        cwd: root, env: { NOMERA_SHIFT_SESSION_ID: HOLDER.sessionUuid, NOMERA_SHIFT_AGENT: HOLDER.name },
      });
      assert.equal(result.exitCode, 0, result.output);
      assert.ok(Buffer.byteLength(result.output) <= 2048);
      const reply = JSON.parse(result.output);
      assert.equal(reply.ok, true, result.output);
      return reply;
    };
    const tasks = [];
    for (const decision of ['accepted', 'rejected']) {
      const created = await cli(['task', 'create', '--id', 'author-' + decision + '-' + era,
        '--title', 'Verify artifact before author decision', '--acceptance', 'The agreed bytes match',
        '--artifact', 'artifact.txt', '--sha256', sha256, '--requires-author-acceptance']);
      assert.deepEqual(created.target, { kind: 'task', id: 'author-' + decision + '-' + era });
      assert.equal(created.taskId, created.target.id);
      assert.equal(created.operation, 'create');
      assert.equal(created.revision, 1);
      assert.equal(created.replayed, false);
      assert.equal(Object.hasOwn(created, 'task'), false);
      const claimed = await cli(['task', 'claim', created.target.id]);
      assert.equal(claimed.replayed, false);
      assert.equal(claimed.result.state, 'in_progress');
      const verification = await cli(['task', 'verify', created.target.id]);
      assert.equal(verification.sha256, sha256, 'the real artifact must satisfy its stored SHA criterion');
      assert.equal(typeof verification.verificationRef, 'string');
      const technical = await cli(['task', 'finish', created.target.id, '--evidence', verification.verificationRef]);
      assert.equal(technical.result.state, 'awaiting_author');
      assert.equal(Object.hasOwn(technical, 'task'), false);
      const ready = store.getTask(created.target.id); // Explicit CURRENT technical-acceptance state.
      assert.equal(ready.state, 'awaiting_author');
      assert.equal(ready.acceptance.requiresAuthorAcceptance, true);
      assert.equal(ready.evidence, verification.verificationRef);
      assert.equal(ready.lastVerified.verification.ref, verification.verificationRef);
      assert.deepEqual(ready.lastVerified.by, { ...HOLDER, role: null });
      assert.equal(ready.authorAcceptance, null);
      assert.equal(ready.assignment.holder.sessionUuid, HOLDER.sessionUuid);
      assert.notEqual(ready.assignment.holder.sessionUuid, AUTHOR.sessionUuid);
      assert.equal(ready.run, null, 'SHA verification requires no fabricated run');
      tasks.push({ decision, ready });
    }
    const grant = ids => {
      const file = path.join(root, '.nomera-shift', 'profile.json');
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      current.acceptance.authorSessionIds = ids;
      fs.writeFileSync(file, JSON.stringify(current) + '\n');
    };
    grant([]);
    const [wire, serverWire] = InMemoryTransport.createLinkedPair();
    const frames = [];
    const send = serverWire.send.bind(serverWire);
    serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
    client = new Client({ name: 'author-accept-mcp-test', version: '1' }, {
      capabilities: {},
      ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
    });
    const server = createCallerBoundServer({
      projectPath: root, actor: AUTHOR,
      env: { NOMERA_SHIFT_SESSION_ID: HOLDER.sessionUuid, NOMERA_SHIFT_AGENT: HOLDER.name },
    });
    serving = await serveStdio(() => server, { transport: serverWire });
    await client.connect(wire);
    assert.equal(client.getProtocolEra(), era);
    const tools = [];
    let cursor;
    do {
      const page = await client.listTools(cursor === undefined ? {} : { cursor });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    const definition = tools.find(item => item.name === TOOL);
    assert.ok(definition, 'caller-bound discovery must expose the author decision');
    assert.equal(definition.annotations.readOnlyHint, false);
    assert.equal(definition.inputSchema.required.includes('assignmentId'), false);
    assert.equal(definition.inputSchema.required.includes('assignmentGeneration'), false);
    const call = async input => {
      await client.callTool({ name: TOOL, arguments: input });
      const frame = frames.findLast(value => value.result?.content);
      assert.ok(frame?.result?.content);
      assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048);
      return JSON.parse(frame.result.content[0].text);
    };

    for (const { decision, ready } of tasks) {
      const input = {
        taskId: ready.id, requestId: randomUUID(), expectedRevision: ready.revision,
        decision, evidence: 'author-review:' + decision + '-' + era,
        ...(decision === 'rejected' ? {
          assignmentId: ready.assignment.id, assignmentGeneration: ready.assignmentGeneration,
        } : {}),
      };
      const before = store.events({ taskId: ready.id, limit: 1000 }).items;
      const denied = { ...input, requestId: randomUUID() };
      const refusal = await call(denied);
      assert.equal(refusal.ok, false, JSON.stringify(refusal));
      assert.equal(refusal.error.code, 'NOT_AUTHORIZED');
      assert.equal(store.getRequest(denied.requestId), null);
      assert.deepEqual(store.getTask(ready.id), ready);
      assert.deepEqual(store.events({ taskId: ready.id, limit: 1000 }).items, before);

      // Match the existing CLI's case-insensitive configured author grant.
      grant([AUTHOR.sessionUuid.toUpperCase()]);
      if (decision === 'rejected') {
        const noGeneration = { ...input, requestId: randomUUID() };
        delete noGeneration.assignmentGeneration;
        for (const [invalid, code] of [
          [{ ...input, requestId: randomUUID(), assignmentId: randomUUID() }, 'STALE_ASSIGNMENT'],
          [{ ...input, requestId: randomUUID(), assignmentGeneration: ready.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT'],
          [noGeneration, 'INVALID_INPUT'],
        ]) {
          const reply = await call(invalid);
          assert.equal(reply.ok, false, JSON.stringify(reply));
          assert.equal(reply.error.code, code);
          assert.equal(store.getRequest(invalid.requestId), null);
          assert.deepEqual(store.getTask(ready.id), ready);
          assert.deepEqual(store.events({ taskId: ready.id, limit: 1000 }).items, before);
        }
      }
      const result = await call(input);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.replayed, false);
      const decided = store.getTask(ready.id);
      const expectedRequest = { projectId: settings.projectId, operation: 'author_acceptance',
        targetId: ready.id, actor: { ...AUTHOR, role: null }, expectedRevision: ready.revision,
        assignmentId: decision === 'rejected' ? ready.assignment.id : null,
        ...(decision === 'rejected' ? { assignmentGeneration: ready.assignmentGeneration } : {}),
        input: { decision, evidence: input.evidence } };
      const receipt = nativeReceipt(store, input.requestId, expectedRequest, {
        state: decision === 'accepted' ? 'completed' : 'open', decision,
      });
      assert.equal(receipt.result.operation, 'author_acceptance');
      assert.equal(receipt.result.actorId, AUTHOR.sessionUuid);
      assert.equal(result.eventSeq, receipt.result.eventSeq);
      shortReply(result, receipt.result, false);
      assert.equal(decided.revision, ready.revision + 1);
      assert.equal(decided.state, decision === 'accepted' ? 'completed' : 'open');
      assert.equal(decided.authorAcceptance.decision, decision);
      assert.equal(decided.authorAcceptance.evidence, input.evidence);
      assert.deepEqual(decided.authorAcceptance.by, { ...AUTHOR, role: null });
      assert.deepEqual(decided.lastVerified, ready.lastVerified);
      assert.equal(decided.run, null);
      if (decision === 'accepted') {
        assert.equal(expectedRequest.assignmentId, null);
        assert.equal(Object.hasOwn(expectedRequest, 'assignmentGeneration'), false);
        assert.deepEqual(decided.assignment, ready.assignment);
        assert.equal(decided.assignmentGeneration, ready.assignmentGeneration);
      } else {
        assert.equal(expectedRequest.assignmentId, ready.assignment.id);
        assert.equal(expectedRequest.assignmentGeneration, ready.assignmentGeneration);
        assert.equal(decided.assignment, null);
        assert.equal(decided.assignmentGeneration, ready.assignmentGeneration + 1);
        assert.deepEqual(decided.runHistory, ready.runHistory);
      }
      const committedEvents = store.events({ taskId: ready.id, limit: 1000 }).items;
      assert.equal(committedEvents.length, before.length + 1);
      assert.equal(committedEvents.at(-1).action, 'author_acceptance');

      grant([]);
      const revoked = { ...input, requestId: randomUUID(), expectedRevision: decided.revision };
      assert.equal((await call(revoked)).error.code, 'NOT_AUTHORIZED');
      assert.equal(store.getRequest(revoked.requestId), null);
      const replay = await call(input);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.requestId, input.requestId);
      assert.equal(replay.eventSeq, receipt.result.eventSeq);
      assert.equal(replay.revision, receipt.result.revision);
      shortReply(replay, receipt.result, true);
      const changed = await call({ ...input, evidence: 'author-review:changed-intent' });
      assert.equal(changed.error.code, 'REQUEST_ID_CONFLICT');
      assert.deepEqual(store.getRequest(input.requestId), receipt);
      assert.deepEqual(store.getTask(ready.id), decided);
      assert.deepEqual(store.events({ taskId: ready.id, limit: 1000 }).items, committedEvents);
    }
  });
