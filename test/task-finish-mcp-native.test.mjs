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
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const TOOL = 'shift_tasks_finish';
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Finish holder' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Other actor' };
const NOW = 2000000000000;
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('MCP finish fixture timed out')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-finish-mcp-native-')));
  const profile = initializeProject(root, { id: 'finish-mcp-native' });
  const settings = taskStoreOptions(profile), cleanup = [], handles = [];
  let clock = NOW;
  const artifact = path.join(root, 'artifact.txt');
  const content = 'The exact artifact required for technical acceptance.\n';
  const sha256 = createHash('sha256').update(content).digest('hex');
  fs.writeFileSync(artifact, content);
  const open = options => {
    const store = openStore({ ...settings, ...options, now: () => clock, leaseMs: 3600000 });
    handles.push(store);
    return store;
  };
  open({ initialize: true }).close();
  const read = action => {
    const store = open();
    try { return action(store); } finally { store.close(); }
  };
  const cli = async args => {
    const result = await runCLI([...args, '--project', root, '--agent-id', A.sessionUuid, '--agent', A.name],
      { cwd: root, env: {}, openStore: open });
    assert.ok(Buffer.byteLength(result.output) <= 2048, result.output);
    return { ...JSON.parse(result.output), exitCode: result.exitCode };
  };
  const ready = async (requiresAuthorAcceptance = false) => {
    const created = await cli(['task', 'create', '--title', 'Finish the actual SHA artifact',
      '--acceptance', 'The artifact bytes match their agreed digest.',
      '--artifact', 'artifact.txt', '--sha256', sha256,
      ...(requiresAuthorAcceptance ? ['--requires-author-acceptance'] : [])]);
    assert.equal(created.ok, true, JSON.stringify(created));
    const claimed = await cli(['task', 'claim', created.taskId, '--revision', String(created.revision)]);
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const task = read(store => store.getTask(created.taskId));
    assert.equal(claimed.taskId, task.id);
    assert.equal(claimed.revision, task.revision);
    assert.equal(claimed.result.assignmentId, task.assignment.id);
    const proof = await cli(['task', 'verify', task.id, '--revision', String(task.revision),
      '--assignment', task.assignment.id, '--generation', String(task.assignmentGeneration)]);
    assert.equal(proof.ok, true, JSON.stringify(proof));
    assert.equal(typeof proof.verificationRef, 'string');
    return { task, input: { taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
      assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
      verification: { ref: proof.verificationRef } } };
  };
  const snapshot = id => read(store => ({ task: store.getTask(id), events: store.events({ taskId: id }).items }));
  const receipt = id => read(store => store.getRequest(id));
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    for (const handle of handles) { try { handle.close(); } catch {} }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, artifact, content, cleanup, open, cli, ready, snapshot, receipt,
    setClock: value => { clock = value; } };
}

async function connect(f, server, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'finish-native-test', version: '1' }, {
    capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  return {
    async tools() {
      const tools = [];
      let cursor;
      do {
        const page = await bounded(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools);
        assert.ok(bytes(frames.at(-1)) <= 65536);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    },
    async call(input) {
      const before = frames.length;
      await bounded(client.callTool({ name: TOOL, arguments: input }));
      const frame = frames.slice(before).findLast(value => value.result?.content);
      assert.ok(frame?.result?.content, JSON.stringify(frames.slice(before)));
      assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
      if (era === 'modern') assert.equal(frame.result.resultType, 'complete');
      return JSON.parse(frame.result.content[0].text);
    },
  };
}

async function caller(f, era, { actor = A, closeError = false, renderError = false } = {}) {
  const stats = { opens: 0, dispatches: 0, verifications: 0, closes: 0, renders: 0 };
  const identity = { ...actor };
  const server = createCallerBoundServer({
    projectPath: f.root, actor: identity, env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name },
    taskStore(options) {
      stats.opens += 1;
      const verify = options.verifyEvidence;
      const store = f.open({ ...options,
        ...(typeof verify === 'function' ? { verifyEvidence(argument) {
          stats.verifications += 1;
          return verify(argument);
        } } : {}),
      });
      return new Proxy(store, { get(target, key) {
        if (key === 'finishTask') return (...args) => {
          stats.dispatches += 1;
          return target.finishTask(...args);
        };
        if (key === 'close') return () => {
          stats.closes += 1;
          target.close();
          if (closeError) throw new Error('Fixture close fault after the actual SQLite close');
        };
        return target[key];
      } });
    },
    ...(renderError ? { taskDetailWriter() {
      stats.renders += 1;
      throw new Error('Fixture result-construction fault after actual finish');
    } } : {}),
  });
  identity.sessionUuid = B.sessionUuid;
  identity.name = B.name;
  return { session: await connect(f, server, era), stats };
}

function finishArgs(input) {
  return ['task', 'finish', input.taskId, '--request-id', input.requestId,
    '--revision', String(input.expectedRevision), '--assignment', input.assignmentId,
    '--generation', String(input.assignmentGeneration), '--evidence', input.verification.ref];
}

for (const era of ['legacy', 'modern']) {
  test('MCP finish advertises a closed tool and records real technical acceptance: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), { session, stats } = await caller(f, era);
      const descriptor = (await session.tools()).find(item => item.name === TOOL);
      assert.ok(descriptor, 'caller-bound discovery must expose the required finish tool');
      assert.equal(descriptor.annotations.readOnlyHint, false);
      assert.equal(descriptor.inputSchema.additionalProperties, false);
      for (const key of ['taskId', 'requestId', 'expectedRevision', 'assignmentId', 'verification']) {
        assert.ok(descriptor.inputSchema.required.includes(key), key);
      }
      assert.equal(descriptor.inputSchema.required.includes('assignmentGeneration'), false);
      assert.deepEqual(descriptor.inputSchema.properties.verification.required, ['ref']);
      assert.equal(descriptor.inputSchema.properties.verification.additionalProperties, false);
      assert.equal(descriptor.inputSchema.properties.verification.properties.ref.maxLength, 10000);
      for (const authorRequired of [false, true]) {
        const { task, input } = await f.ready(authorRequired);
        const result = await session.call(input);
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.committed, true);
        assert.equal(result.replayed, false);
        assert.equal(result.result.state, authorRequired ? 'awaiting_author' : 'completed');
        const stored = f.snapshot(task.id).task;
        assert.equal(stored.state, authorRequired ? 'awaiting_author' : 'completed');
        assert.equal(stored.revision, task.revision + 1);
        assert.equal(stored.run, null, 'Finishing a SHA criterion must not invent an operation');
        assert.equal(stored.lastVerified.by.sessionUuid, A.sessionUuid);
        assert.equal(stored.lastVerified.verification.ref, input.verification.ref);
        assert.equal(stored.authorAcceptance, null);
        const receipt = f.receipt(input.requestId);
        assert.equal(receipt.operation, 'finish');
        const intent = { projectId: 'finish-mcp-native', operation: 'finish', targetId: task.id,
          actor: { ...A, role: null }, expectedRevision: task.revision, assignmentId: task.assignment.id,
          assignmentGeneration: task.assignmentGeneration, input: { verification: input.verification } };
        assert.equal(receipt.result.digest, createHash('sha256').update(canonicalJSON(intent)).digest('hex'));
        assert.equal(receipt.result.actorId, A.sessionUuid);
        assert.equal(receipt.result.target.id, task.id);
        assert.equal(receipt.result.revision, stored.revision);
        assert.equal(receipt.result.eventSeq, result.eventSeq);
      }
      assert.deepEqual(stats, { opens: 2, dispatches: 2, verifications: 2, closes: 2, renders: 0 });
    });

  test('MCP finish preserves real proof, permission and stale-fence refusals without changes: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), { task, input } = await f.ready();
      const { session, stats } = await caller(f, era);
      const before = f.snapshot(task.id);
      const reject = async (client, changes, code) => {
        const request = { ...input, requestId: randomUUID(), ...changes };
        const result = await client.call(request);
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.error.code, code, JSON.stringify(result));
        assert.equal(result.effect, 'absent');
        assert.equal(f.receipt(request.requestId), null);
        assert.deepEqual(f.snapshot(task.id), before);
      };
      await reject(session, { expectedRevision: task.revision - 1 }, 'REVISION_CONFLICT');
      await reject(session, { assignmentGeneration: task.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT');
      const other = await caller(f, era, { actor: B });
      await reject(other.session, {}, 'NOT_AUTHORIZED');
      assert.equal(other.stats.verifications, 0);
      assert.equal(stats.verifications, 0);
      fs.writeFileSync(f.artifact, 'The artifact no longer matches the recorded verification.\n');
      await reject(session, {}, 'ARTIFACT_HASH_MISMATCH');
      assert.equal(stats.verifications, 1, 'The actual verifier must inspect the changed artifact');
      assert.equal(stats.opens, stats.closes);
      assert.equal(other.stats.opens, other.stats.closes);
    });

  test('MCP finish replays the native CLI receipt without re-verifying changed evidence: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), { task, input } = await f.ready();
      const first = await f.cli(finishArgs(input));
      assert.equal(first.ok, true, JSON.stringify(first));
      const originalReceipt = f.receipt(input.requestId), before = f.snapshot(task.id);
      fs.writeFileSync(f.artifact, 'Changed after the successful native finish.\n');
      f.setClock(Date.parse(task.assignment.expiresAt) + 1);
      const { session, stats } = await caller(f, era);
      const result = await session.call(input);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.committed, true);
      assert.equal(result.replayed, true);
      assert.equal(result.eventSeq, originalReceipt.result.eventSeq);
      assert.equal(result.result.state, 'completed');
      assert.equal(stats.verifications, 0);
      assert.deepEqual(f.receipt(input.requestId), originalReceipt);
      assert.deepEqual(f.snapshot(task.id), before);
      const conflicting = await session.call({ ...input, verification: { ref: 'verification:different-intent' } });
      assert.equal(conflicting.ok, false);
      assert.equal(conflicting.error.code, 'REQUEST_ID_CONFLICT', JSON.stringify(conflicting));
      assert.equal(stats.verifications, 0);
      assert.deepEqual(f.receipt(input.requestId), originalReceipt);
      assert.deepEqual(f.snapshot(task.id), before);
      assert.deepEqual([stats.opens, stats.dispatches, stats.closes], [2, 2, 2]);
    });

  test('MCP finish stays absent in readonly mode and rejects actor and proof-schema overrides: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), { task, input } = await f.ready(), before = f.snapshot(task.id);
      const readonly = await connect(f, createReadOnlyServer({ projectPath: f.root, env: {} }), era);
      assert.equal((await readonly.tools()).some(item => item.name === TOOL), false);
      const refused = await readonly.call(input);
      assert.equal(refused.ok, false);
      assert.equal(refused.error.code, 'MCP_TOOL_NOT_FOUND');
      const { session, stats } = await caller(f, era);
      const invalid = [
        { ...input, actor: B },
        { ...input, verification: { ref: '' } },
        { ...input, verification: { ref: '   ' } },
        { ...input, verification: { ref: 'x'.repeat(10001) } },
        { ...input, verification: { ref: input.verification.ref, accepted: true } },
        { ...input, assignmentId: null },
      ];
      for (const candidate of invalid) {
        const result = await session.call(candidate);
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.error.code, 'TASK_OPERATION_INPUT_INVALID', JSON.stringify(result));
      }
      assert.deepEqual(stats, { opens: 0, dispatches: 0, verifications: 0, closes: 0, renders: 0 });
      assert.equal(f.receipt(input.requestId), null);
      assert.deepEqual(f.snapshot(task.id), before);
    });
}

for (const channel of ['CLI', 'legacy', 'modern'])
  for (const kind of ['stored verification', 'review reference']) test('finish reports an invalid ' + kind + ' as absent: ' + channel,
  { timeout: 15000 }, async t => {
    const f = fixture(t), { task, input } = await f.ready();
    if (kind === 'review reference') {
      input.verification = { ref: 'review:missing-native-review' };
    } else {
      const file = path.join(f.root, '.nomera-shift', 'verifications', input.verification.ref.slice('verification:'.length) + '.json');
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      record.id = randomUUID();
      fs.writeFileSync(file, JSON.stringify(record) + '\n');
    }
    const before = f.snapshot(task.id);
    const result = channel === 'CLI' ? await f.cli(finishArgs(input))
      : await (await caller(f, channel)).session.call(input);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'VERIFICATION_RECORD_INVALID');
    if (channel !== 'CLI') assert.equal(result.dispatched, true);
    assert.equal(result.effect, 'absent');
    assert.notEqual(result.committed, true);
    if (channel === 'CLI') assert.equal(result.exitCode, 1);
    assert.equal(f.receipt(input.requestId), null);
    assert.deepEqual(f.snapshot(task.id), before);
  });

for (const mode of ['close', 'render']) {
  test('MCP finish retains its actual committed receipt after ' + mode + ' failure',
    { timeout: 15000 }, async t => {
      const f = fixture(t), { task, input } = await f.ready();
      const { session, stats } = await caller(f, 'modern', {
        closeError: mode === 'close', renderError: mode === 'render',
      });
      const result = await session.call(input);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.committed, true);
      assert.equal(result.replayed, false);
      assert.equal(result.requestId, input.requestId);
      assert.equal(result.taskId, task.id);
      assert.equal(result.revision, task.revision + 1);
      assert.equal(result.error.code, mode === 'close' ? 'STORE_CLOSE_FAILED' : 'RESULT_COMMITTED_OUTPUT_FAILED');
      const receipt = f.receipt(input.requestId);
      assert.ok(receipt, 'The actual SQLite mutation must survive the response failure');
      assert.equal(result.eventSeq, receipt.result.eventSeq);
      assert.equal(f.snapshot(task.id).task.state, 'completed');
      assert.deepEqual([stats.opens, stats.dispatches, stats.verifications, stats.closes], [1, 1, 1, 1]);
      assert.equal(stats.renders, mode === 'render' ? 1 : 0);
      assert.equal(JSON.stringify(result).includes('Fixture '), false);
    });
}
