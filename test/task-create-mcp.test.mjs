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
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore, StoreError } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { runCLI } from '../src/cli.mjs';

const TOOL = 'shift_tasks_create';
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Create caller A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Create caller B' };
const GENERATED = /^vt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
const inputFor = (fields = {}) => ({
  requestId: randomUUID(), title: 'Create actual work', acceptance: 'Preserve the agreed result.', ...fields,
});

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-create-mcp-')));
  fs.mkdirSync(path.join(root, 'allowed'));
  fs.mkdirSync(path.join(root, 'other'));
  const profile = initializeProject(root, { id: 'create-mcp', artifactRoots: ['allowed'] });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configureRoots = artifactRoots => {
    const current = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    fs.writeFileSync(profileFile, JSON.stringify({ ...current, artifactRoots }) + '\n');
  };
  const open = options => openStore(options);
  // Only the fixture seed/observer handle has unconditional authority.
  const store = open({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  const cleanup = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      try { store.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  });
  const snapshot = () => {
    const events = store.events({ limit: 1000 }).items;
    const ids = [...new Set(events.map(event => event.taskId))].sort();
    return { tasks: ids.map(id => store.getTask(id)), events };
  };
  return { root, profile, store, open, cleanup, configureRoots, snapshot };
}

// The original create operand is retained by the fixture, not recovered from
// a current task or an expired full receipt. Use the native canonicalizer.
function createIntentDigest(f, input, actor = A) {
  return createHash('sha256').update(canonicalJSON({
    projectId: f.profile.projectId, operation: 'create', targetId: null,
    actor: { ...actor, role: actor.role ?? null },
    expectedRevision: null, assignmentId: null, input,
  })).digest('hex');
}
function assertCreateReceipt(f, receipt, input, actor = A) {
  const digest = createIntentDigest(f, input, actor);
  assert.equal(receipt.operation, 'create');
  assert.equal(receipt.digest, digest, 'Exact original input, omitted fields and caller identity bind the native intent.');
  assert.equal(receipt.result.digest, digest);
  assert.equal(receipt.result.requestId, receipt.requestId);
  assert.equal(receipt.result.operation, 'create');
  assert.equal(receipt.result.projectId, f.profile.projectId);
  assert.equal(receipt.result.actorId, actor.sessionUuid);
  assert.equal(receipt.result.target.kind, 'task');
  assert.equal(receipt.result.revision, 1);
  assert.deepEqual(receipt.result.result, { state: 'open' });
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);
  return receipt.result;
}

async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Create MCP fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}

async function connect(f, era, actor = A, options = {}) {
  const server = createCallerBoundServer({
    projectPath: f.root, actor,
    env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name },
    taskStore: f.open, ...options,
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], reply = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'create-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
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
    client, frames,
    async call(input, name = TOOL) {
      const firstFrame = frames.length;
      await bounded(client.callTool({ name, arguments: input }));
      const frame = frames.slice(firstFrame).findLast(value => value.result?.content);
      assert.ok(frame?.result?.content);
      assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
      const result = JSON.parse(frame.result.content[0].text);
      assert.equal(frame.result.isError === true, result.ok === false);
      return result;
    },
  };
}

async function refused(f, session, input, code) {
  const before = f.snapshot();
  const result = await session.call(input);
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, code, JSON.stringify(result));
  assert.deepEqual(f.snapshot(), before, code + ' must not change tasks or events.');
  assert.equal(f.store.getRequest(input.requestId), null, code + ' must not publish a receipt.');
  return result;
}

for (const era of ['legacy', 'modern']) {
  test('M13 rejects unpaired UTF-16 by field before task and role dispatch: ' + era, async t => {
    const f = fixture(t), before = f.snapshot();
    const requestInventory = () => {
      const { dbPath, projectId } = taskStoreOptions(f.profile);
      const observer = createSqliteClient({ dbPath, projectId, readOnly: true });
      try {
        const { receipts, requestEvents } = observer.call('export');
        return { receipts, requestEvents };
      } finally { observer.close(); }
    };
    const requestsBefore = requestInventory();
    let opened = 0;
    const open = options => { opened++; return f.open(options); };
    const { call } = await connect(f, era, A, { taskStore: open });
    const invalid = 'do-not-echo-\ud800', low = '\udc00';
    const edit = { title: low }, role = { id: 'editor', title: invalid, criticality: 'critical' };
    const cli = async (args, requestId, name = A.name) => {
      const result = await runCLI([...args, '--project', f.root, '--agent-id', A.sessionUuid, '--request-id', requestId],
        { cwd: f.root, env: { NOMERA_SHIFT_AGENT: name }, openStore: open });
      assert.ok(Buffer.byteLength(result.output) <= 2048);
      assert.equal(result.exitCode, 1, result.output);
      return JSON.parse(result.output);
    };
    const check = (value, field) => {
      assert.equal(value.ok, false);
      assert.equal(value.effect, 'absent');
      assert.equal(value.error.code, 'UTF8_TEXT_INVALID');
      assert.equal(value.error.field, field);
      assert.doesNotMatch(JSON.stringify(value), /do-not-echo/);
    };
    const create = ['task', 'create', '--title', 'Task', '--acceptance', 'Done'];
    for (const [field, args, tool, input] of [
      ['input.title', ['task', 'create', '--title', invalid, '--acceptance', 'Done'], TOOL,
        { title: invalid, acceptance: 'Done' }],
      ['input.source', [...create, '--source', low], TOOL, { title: 'Task', acceptance: 'Done', source: low }],
      ['input.changes.title', ['task', 'edit', 't', '--revision', '1', '--changes', JSON.stringify(edit)],
        'shift_tasks_edit', { taskId: 't', expectedRevision: 1, changes: edit }],
      ['input.role.title', ['role', 'create', '--policy-revision', '1', '--definition', JSON.stringify(role)],
        'shift_roles_create', { expectedPolicyRevision: 1, role }],
      ['input.taskId', ['task', 'verify', invalid], 'shift_tasks_verify', { taskId: invalid }],
      ['input.requestId', ['role', 'join'], 'shift_roles_join', {}],
    ]) {
      const requestId = field === 'input.requestId' ? invalid : randomUUID();
      check(await cli(args, requestId), field);
      check(await call({ ...input, requestId }, tool), field);
      if (field === 'input.requestId') {
        assert.throws(() => f.store.getRequest(requestId), error => {
          assert.ok(error instanceof StoreError);
          assert.equal(error.code, 'INVALID_INPUT');
          assert.equal(error.details?.field, 'requestId');
          return true;
        });
      } else {
        assert.equal(f.store.getRequest(requestId), null);
      }
    }
    check(await cli(create, randomUUID(), invalid), 'actor.name');
    const emptyAgentRequest = randomUUID();
    check(await cli([...create, '--agent', ''], emptyAgentRequest, invalid), 'actor.name');
    assert.equal(f.store.getRequest(emptyAgentRequest), null);
    check(await call({ taskId: invalid, requestId: randomUUID(), commandRef: 'command.json',
      expectedRevision: 1, assignmentId: null, attemptId: randomUUID() }, 'shift_tasks_start'), 'input.taskId');
    check(await call(inputFor({ acceptance: { criterion: { type: 'manual', description: invalid } } })),
      'input.acceptance.criterion.description');
    check(await call(inputFor({ acceptance: { criterion: { type: 'sha256', artifact: invalid } } })),
      'input.acceptance.criterion.artifact');
    check(await call({ requestId: randomUUID(), expectedPolicyRevision: 1,
      delta: { upsert: [{ id: 'r', instructions: low }] } }, 'shift_roles_policy_update'),
      'input.delta.upsert.instructions');
    const badActor = await connect(f, era, { ...A, name: invalid }, { taskStore: open });
    check(await badActor.call(inputFor()), 'actor.name');
    assert.equal(opened, 0);
    assert.deepEqual(f.snapshot(), before);
    assert.deepEqual(requestInventory(), requestsBefore,
      'Refused inputs must preserve every actual receipt and request event.');
    const title = 'text-\uD83D\uDCDD-\uFFFD-\\ud800', requestId = randomUUID();
    const validInput = inputFor({ requestId, title });
    const valid = await call(validInput);
    assert.equal(valid.ok, true);
    const validReceipt = f.store.getRequest(requestId);
    assertCreateReceipt(f, validReceipt, { title, acceptance: validInput.acceptance });
    assert.equal(f.store.getTask(validReceipt.result.target.id).title, title);
    for (const [agentFlag, environmentName, expectedName] of [
      ['', 'fallback-valid', 'fallback-valid'],
      ['explicit-valid', invalid, 'explicit-valid'],
    ]) {
      const validRequest = randomUUID();
      const validCLI = await runCLI([...create, '--agent', agentFlag, '--project', f.root,
        '--agent-id', A.sessionUuid, '--request-id', validRequest],
      { cwd: f.root, env: { NOMERA_SHIFT_AGENT: environmentName }, openStore: open });
      assert.equal(validCLI.exitCode, 0, validCLI.output);
      const value = JSON.parse(validCLI.output);
      assert.equal(value.ok, true);
      assert.notEqual(f.store.getRequest(validRequest), null);
      const event = f.store.events({ afterSeq: value.eventSeq - 1, limit: 1 }).items[0];
      assert.equal(event.seq, value.eventSeq);
      assert.equal(event.actor.name, expectedName);
    }
  });

  test('MCP create discovers a closed operand and commits/replays generated and explicit IDs: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), actor = { ...A };
      const session = await connect(f, era, actor);
      actor.sessionUuid = B.sessionUuid;
      const beforeDiscovery = f.snapshot(), tools = [];
      let cursor;
      do {
        const page = await bounded(session.client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools);
        assert.ok(bytes(session.frames.at(-1)) <= 65536);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      const definition = tools.find(value => value.name === TOOL);
      assert.ok(definition);
      assert.equal(definition.annotations.readOnlyHint, false);
      assert.equal(definition.inputSchema.additionalProperties, false);
      assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(),
        ['acceptance', 'dependencies', 'expectedPolicyRevision', 'id', 'next', 'ownerProof',
          'priority', 'requestId', 'resource', 'role', 'source', 'title']);
      assert.equal(definition.inputSchema.required.includes('ownerProof'), false);
      assert.equal(definition.inputSchema.required.includes('expectedPolicyRevision'), false);
      assert.equal(definition.inputSchema.properties.ownerProof.type, 'object');
      assert.equal(definition.inputSchema.properties.ownerProof.additionalProperties, true);
      assert.deepEqual(definition.inputSchema.properties.expectedPolicyRevision.anyOf, [
        { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { type: 'null' },
      ]);
      assert.deepEqual([...definition.inputSchema.required].sort(), ['acceptance', 'requestId', 'title']);
      assert.deepEqual(f.snapshot(), beforeDiscovery);

      const generated = inputFor({ title: 'Generated work', acceptance: 'Native acceptance text.' });
      const created = await session.call(generated);
      assert.equal(created.ok, true, JSON.stringify(created));
      const firstReceipt = f.store.getRequest(generated.requestId);
      const generatedId = firstReceipt.result.target.id;
      assert.match(generatedId, GENERATED);
      const nativeAcceptance = {
        criterion: { type: 'manual', description: 'Keep this independent native criterion.' },
        requiresAuthorAcceptance: true, metadata: { origin: 'create fixture' },
      };
      const explicit = inputFor({
        id: 'explicit-create', acceptance: nativeAcceptance, source: 'fixture:source',
        priority: 0, role: 'configured-leaf', resource: 'fixture:resource',
        dependencies: [generatedId], next: 'Claim the prepared work.',
      });
      const second = await session.call(explicit);
      assert.equal(second.ok, true, JSON.stringify(second));
      for (const [input, result, expectedInput] of [
        [generated, created, { title: generated.title, acceptance: generated.acceptance }],
        [explicit, second, {
          id: explicit.id, title: explicit.title, acceptance: nativeAcceptance, source: explicit.source,
          priority: 0, role: explicit.role, resource: explicit.resource, dependencies: [generatedId],
          nextAction: explicit.next,
        }],
      ]) {
        const receipt = f.store.getRequest(input.requestId), task = f.store.getTask(receipt.result.target.id);
        assert.equal(receipt.operation, 'create');
        assertCreateReceipt(f, receipt, expectedInput);
        assert.equal(result.taskId, task.id);
        assert.equal(result.committed, true);
        assert.equal(result.replayed, false);
        assert.equal(result.eventSeq, receipt.result.eventSeq);
        assert.equal(result.revision, receipt.result.revision);
        assert.deepEqual(result.result, receipt.result.result);
        assert.equal(Object.hasOwn(result, 'task'), false);
        assert.equal(task.state, 'open');
        assert.equal(task.revision, 1);
        assert.equal(task.assignmentGeneration, 0);
        assert.equal(task.assignment, null);
        assert.equal(task.run, null);
        assert.deepEqual(task.runHistory, []);
        assert.deepEqual(task.acceptance, input === generated
          ? { criterion: generated.acceptance, requiresAuthorAcceptance: false } : nativeAcceptance);
        assert.equal(task.source, input.source ?? 'agent:' + A.sessionUuid);
        assert.equal(task.nextAction, input.next ?? '');
        assert.deepEqual(task.dependencies, input.dependencies ?? []);
        const beforeReplay = f.snapshot();
        const replay = await session.call(input);
        assert.equal(replay.ok, true, JSON.stringify(replay));
        assert.equal(replay.replayed, true);
        assert.equal(replay.taskId, task.id);
        assert.equal(replay.eventSeq, receipt.result.eventSeq);
        assert.equal(replay.revision, receipt.result.revision);
        assert.deepEqual(replay.result, receipt.result.result);
        const conflict = await session.call({ ...input, title: input.title + ' changed' });
        assert.equal(conflict.error?.code, 'REQUEST_ID_CONFLICT');
        assert.deepEqual(f.store.getRequest(input.requestId), receipt);
        assert.deepEqual(f.snapshot(), beforeReplay);
      }
      assert.equal(f.snapshot().events.length, 2, 'Two accepted intents create exactly two tasks.');
      assert.notEqual(firstReceipt.digest, createIntentDigest(f,
        { id: generatedId, title: generated.title, acceptance: generated.acceptance }),
      'A generated output ID was not inserted into the original create input.');
    });

  test('MCP create reuses a CLI prepared-manual receipt and keeps Store dependency/collision refusals: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), requestId = randomUUID();
      const title = 'Prepared manual input', description = 'Accept exactly this manual result.';
      const cli = await runCLI([
        'task', 'create', '--title', title, '--acceptance', description,
        '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name, '--request-id', requestId,
      ], { cwd: f.root, env: {}, openStore: f.open });
      assert.equal(cli.exitCode, 0, cli.output);
      const cliResult = JSON.parse(cli.output), receipt = f.store.getRequest(requestId);
      assert.match(receipt.result.target.id, GENERATED);
      const acceptance = { criterion: { type: 'manual', description }, requiresAuthorAcceptance: false };
      assertCreateReceipt(f, receipt, { title, acceptance });
      const session = await connect(f, era), before = f.snapshot();
      const replay = await session.call({ requestId, title, acceptance });
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.taskId, receipt.result.target.id);
      assert.equal(replay.eventSeq, cliResult.eventSeq);
      assert.deepEqual(f.store.getRequest(requestId), receipt);
      assert.deepEqual(f.snapshot(), before);
      await refused(f, session, inputFor({ id: receipt.result.target.id }), 'TASK_EXISTS');
      await refused(f, session, inputFor({ dependencies: ['missing-dependency'] }), 'TASK_NOT_FOUND');
      await refused(f, session, inputFor({ id: 'self-cycle', dependencies: ['self-cycle'] }), 'DEPENDENCY_CYCLE');
    });

  test('MCP create keeps SHA and independent-review scope checks after receipt replay: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), authorizationCalls = [];
      const session = await connect(f, era, A, {
        taskStore(settings) {
          const authorize = settings.authorize;
          return f.open({ ...settings, authorize(argument) {
            authorizationCalls.push(argument.action);
            return authorize(argument);
          } });
        },
      });
      const criteria = [
        ref => ({ type: 'sha256', artifact: ref, expectedSha256: 'a'.repeat(64), description: 'Future agreed bytes.' }),
        ref => ({ type: 'manual', description: 'Independent review of the agreed change.',
          independentReview: { authors: [A.sessionUuid],
            subject: { ref, sha256: 'b'.repeat(64), revision: 'fixture-source-revision' } } }),
      ];
      const completed = [];
      for (const [index, criterion] of criteria.entries()) {
        await refused(f, session, inputFor({
          acceptance: { criterion: criterion('other/future-' + index + '.patch') },
        }), 'ARTIFACT_OUTSIDE_ROOTS');
        const ref = 'allowed/not-created/future-' + index + '.patch';
        const input = inputFor({ acceptance: { criterion: criterion(ref) } });
        const result = await session.call(input);
        assert.equal(result.ok, true, JSON.stringify(result));
        const receipt = f.store.getRequest(input.requestId);
        assert.deepEqual(f.store.getTask(receipt.result.target.id).acceptance.criterion, criterion(ref));
        assertCreateReceipt(f, receipt, { title: input.title, acceptance: input.acceptance });
        completed.push({ input, receipt });
      }
      assert.equal(fs.existsSync(path.join(f.root, 'allowed', 'not-created')), false);
      assert.deepEqual(authorizationCalls, ['create', 'create', 'create', 'create']);
      f.configureRoots(['other']);
      const beforeReplay = f.snapshot(), calls = authorizationCalls.length;
      for (const { input, receipt } of completed) {
        const replay = await session.call(input);
        assert.equal(replay.ok, true, JSON.stringify(replay));
        assert.equal(replay.replayed, true);
        assert.equal(replay.taskId, receipt.result.target.id);
        assert.equal(replay.eventSeq, receipt.result.eventSeq);
        const conflict = await session.call({ ...input, title: 'Different intent' });
        assert.equal(conflict.error?.code, 'REQUEST_ID_CONFLICT');
        assert.deepEqual(f.store.getRequest(input.requestId), receipt);
      }
      assert.equal(authorizationCalls.length, calls, 'Receipt replay and conflict precede current scope grants.');
      assert.deepEqual(f.snapshot(), beforeReplay);
      for (const { input } of completed) {
        await refused(f, session, { ...input, requestId: randomUUID() }, 'ARTIFACT_OUTSIDE_ROOTS');
      }
      assert.equal(authorizationCalls.length, calls + 2);
      f.configureRoots(['missing-artifact-root']);
      const beforeUnavailableRoot = f.snapshot(), callsBeforeUnavailableRoot = authorizationCalls.length;
      for (const { input, receipt } of completed) {
        const replay = await session.call(input);
        assert.equal(replay.ok, true, JSON.stringify(replay));
        assert.equal(replay.replayed, true);
        assert.equal(replay.taskId, receipt.result.target.id);
        assert.equal(replay.eventSeq, receipt.result.eventSeq);
        const conflict = await session.call({ ...input, title: 'Changed while the artifact root is unavailable' });
        assert.equal(conflict.error?.code, 'REQUEST_ID_CONFLICT');
        assert.deepEqual(f.store.getRequest(input.requestId), receipt);
      }
      assert.equal(authorizationCalls.length, callsBeforeUnavailableRoot);
      assert.deepEqual(f.snapshot(), beforeUnavailableRoot);
      assert.equal(fs.existsSync(path.join(f.root, 'missing-artifact-root')), false);
    });

  test('MCP create rejects caller overrides before Store and leaves native M04 semantics to Store: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      let opened = 0;
      const session = await connect(f, era, A, { taskStore(options) { opened += 1; return f.open(options); } });
      for (const fields of [
        { taskId: 'forbidden-target' }, { expectedRevision: 1 }, { assignmentId: null },
        { assignmentGeneration: 0 }, { actor: B }, { project: f.root }, { env: {} },
        { priority: 5 }, { acceptance: null },
      ]) {
        const result = await refused(f, session, inputFor(fields), 'TASK_OPERATION_INPUT_INVALID');
        assert.equal(result.effect, 'absent');
      }
      const missing = inputFor();
      delete missing.acceptance;
      await refused(f, session, missing, 'TASK_OPERATION_INPUT_INVALID');
      assert.equal(opened, 0);
      const largeId = '\u0000'.repeat(199) + 'x';
      const budget = await refused(f, session, inputFor({ requestId: largeId, id: largeId }),
        'MCP_TASK_OUTPUT_TOO_LARGE');
      assert.equal(budget.effect, 'absent');
      assert.equal(opened, 0, 'Explicit target recovery must fit before opening Store.');
      const nativeInput = inputFor({ acceptance: { criterion: { type: 'manual' } } });
      const native = await refused(f, session, nativeInput, 'INVALID_MANUAL_CRITERION');
      assert.equal(native.requestId, nativeInput.requestId);
      assert.equal(Object.hasOwn(native, 'taskId'), false, 'No generated ID exists before a committed receipt.');
      assert.equal(opened, 1, 'Native criterion validation belongs to the actual Store/M04.');
    });

  test('MCP create keeps the real generated identity after detail or close failure with one effect: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), healthy = await connect(f, era);
      for (const mode of ['detail', 'close']) {
        let creates = 0, closes = 0, details = 0;
        const broken = await connect(f, era, A, {
          taskStore(options) {
            const actual = f.open(options);
            return new Proxy(actual, { get(target, key) {
              if (key === 'createTask') return (...args) => { creates += 1; return target.createTask(...args); };
              if (key === 'close') return () => {
                closes += 1; target.close();
                if (mode === 'close') throw new Error('Private generated-task close fault');
              };
              return target[key];
            } });
          },
          ...(mode === 'detail' ? { taskDetailWriter() {
            // Short create output no longer contains the long task title.
            // Fail the existing output-writer acquisition once; the separate
            // 4KiB caller controls retain actual failed-publication coverage.
            details += 1;
            throw new Error('Private generated-task detail fault');
          } } : {}),
        });
        const input = inputFor({ title: mode === 'detail' ? 'Long task ' + 'x'.repeat(6000) : 'Close failure task' });
        const before = f.snapshot(), result = await broken.call(input);
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.error?.code, mode === 'detail' ? 'RESULT_COMMITTED_OUTPUT_FAILED' : 'STORE_CLOSE_FAILED');
        if (mode === 'detail') {
          assert.equal(result.error.causeCode, 'MCP_TASK_OPERATION_FAILED');
          assert.equal(details, 1);
        }
        assert.equal(result.committed, true);
        assert.equal(result.replayed, false);
        assert.equal(result.requestId, input.requestId);
        assert.match(result.taskId, GENERATED);
        const receipt = f.store.getRequest(input.requestId), current = f.store.getTask(result.taskId);
        assert.equal(result.taskId, receipt.result.target.id);
        assert.equal(result.revision, 1);
        assert.equal(result.eventSeq, receipt.result.eventSeq);
        assert.equal(current.title, input.title);
        assert.equal(current.state, 'open');
        assert.equal(current.assignment, null);
        assert.equal(current.run, null);
        assertCreateReceipt(f, receipt, { title: input.title, acceptance: input.acceptance });
        assert.notEqual(receipt.digest, createIntentDigest(f,
          { id: result.taskId, title: input.title, acceptance: input.acceptance }),
        'The generated result ID remains absent from the original canonical input.');
        assert.equal(creates, 1);
        assert.equal(closes, 1);
        assert.equal(f.snapshot().events.length, before.events.length + 1);
        assert.equal(JSON.stringify(result).includes('Private generated-task'), false);
        const committed = f.snapshot(), replay = await healthy.call(input);
        assert.equal(replay.ok, true, JSON.stringify(replay));
        assert.equal(replay.replayed, true);
        assert.equal(replay.taskId, result.taskId);
        assert.equal(replay.eventSeq, result.eventSeq);
        assert.deepEqual(f.store.getRequest(input.requestId), receipt);
        assert.deepEqual(f.snapshot(), committed, 'Recovering the reply must not create a second task.');
      }
    });
}
