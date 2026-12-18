// Intent-only public caller tests. The real builder reads an approved command;
// no lifecycle reservation, launcher, inspection or process is invoked.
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
import { initializeProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, StoreError } from '../src/store.mjs';
import { buildLaunchOwnerIntent } from '../src/launch.mjs';
import { detailWriter, readDetailPage } from '../src/format.mjs';
import { VERSION } from '../src/version.mjs';

const UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const owns = (value, key) => Object.hasOwn(value, key);
const stableFields = ['projectId', 'taskId', 'attemptId', 'resourceId', 'taskRevision',
  'assignmentId', 'initiatingSessionId', 'shiftVersion', 'commandRef', 'commandDigest'];
function frozenTree(value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) frozenTree(child);
}
function fixture(t, { large = false, closeFailure = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-owner-intent-')));
  const actor = { sessionUuid: UUID, name: large ? '◆'.repeat(200) : '  Intent\ttransport caller  ', role: null };
  const projectId = large ? 'intent-' + 'p'.repeat(89) : 'owner-intent-transport';
  const id = large ? 'task-' + 't'.repeat(123) : randomUUID();
  const resourceId = large ? 'resource-' + 'r'.repeat(119) : 'intent-resource';
  const commandRef = large ? 'command-' + 'c'.repeat(137) + '.json' : 'approved-command.json';
  initializeProject(root, { id: projectId });
  fs.mkdirSync(path.join(root, 'out'));
  const commandBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, executable: process.execPath, args: ['--version'], cwd: '.',
    artifacts: ['out/result.json'], resultRef: 'out/result.json', resourceId,
  }) + '\n');
  fs.writeFileSync(path.join(root, commandRef), commandBytes, { flag: 'wx' });
  const commandDigest = createHash('sha256').update(commandBytes).digest('hex');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configured = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  configured.runner = { adapter: 'local', commands: { [commandRef]: commandDigest } };
  fs.writeFileSync(profileFile, JSON.stringify(configured) + '\n');
  const profile = loadProject(root, { capability: 'task' });
  const handles = [], cleanup = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { errors.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Intent transport cleanup failed.');
  });
  const native = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  handles.push(native);
  native.createTask({ id, title: 'Prepare the original launch intent.', resource: resourceId,
    acceptance: 'Inspect the prepared signing input.' }, { actor, requestId: randomUUID() });
  const created = native.getTask(id);
  native.claimTask(id, {}, { actor, requestId: randomUUID(), expectedRevision: created.revision,
    assignmentId: null, assignmentGeneration: created.assignmentGeneration });
  const task = native.getTask(id);
  const calls = { opens: [], closes: 0, histories: [], nativeLaunch: 0, launch: 0,
    inspect: 0, builds: [], intents: [], details: 0 };
  const control = { intentMode: true };
  const observedOpen = options => {
    calls.opens.push({ readOnly: options.readOnly, initialize: options.initialize });
    const store = openStore(options);
    handles.push(store);
    const historical = method => (...args) => {
      calls.histories.push(method);
      if (control.intentMode) assert.fail('Intent preparation must not inspect historical requests or authority.');
      return store[method](...args);
    };
    return { ...store,
      getRequest: historical('getRequest'),
      getRequestEvidence: historical('getRequestEvidence'),
      getRolePolicy: historical('getRolePolicy'),
      authorizeLaunchTask() { calls.nativeLaunch++; assert.fail('Intent preparation must not mutate Store.'); },
      close() {
        calls.closes++;
        store.close();
        if (closeFailure) throw new StoreError('INTENT_CLOSE_FIXTURE', 'Read handle closed with a reported failure.');
      },
    };
  };
  const launchIntent = args => {
    const selected = {};
    for (const key of ['actor', 'requestId', 'attemptId', 'commandRef', 'expectedRevision',
      'assignmentId', 'assignmentGeneration', 'expectedPolicyRevision', 'ownerProof']) {
      if (owns(args, key)) selected[key] = structuredClone(args[key]);
    }
    calls.builds.push(selected);
    const intent = buildLaunchOwnerIntent(args);
    frozenTree(intent);
    calls.intents.push(intent);
    return intent;
  };
  const launch = () => {
    calls.launch++;
    throw new StoreError('PROJECT_OWNER_SIGNATURE_INVALID', 'Ordinary start transport boundary refusal.');
  };
  const inspect = () => { calls.inspect++; assert.fail('Signing preparation must not inspect a run.'); };
  const events = () => native.events({ taskId: id, limit: 1000 }).items;
  return { root, actor, profile, native, task, resourceId, commandRef, commandDigest, large,
    calls, control, cleanup, observedOpen, launchIntent, launch, inspect, events,
    taskBefore: structuredClone(task), eventsBefore: events() };
}
function request(f, extra = {}) {
  return { taskId: f.task.id, requestId: f.large ? 'request-' + 'q'.repeat(120) : randomUUID(),
    attemptId: f.large ? 'attempt-' + 'a'.repeat(120) : 'attempt-' + randomUUID(),
    commandRef: f.commandRef, expectedRevision: f.task.revision,
    assignmentId: f.task.assignment.id, assignmentGeneration: f.task.assignmentGeneration,
    expectedPolicyRevision: null, intentOnly: true, ...extra };
}
function cliArgs(f, input) {
  const args = ['task', 'start', input.taskId, '--project', f.root,
    '--agent-id', f.actor.sessionUuid, '--agent', f.actor.name];
  for (const [field, flag] of [
    ['requestId', 'request-id'], ['attemptId', 'attempt'], ['commandRef', 'command'],
    ['expectedRevision', 'revision'], ['assignmentId', 'assignment'],
    ['assignmentGeneration', 'generation'], ['expectedPolicyRevision', 'policy-revision'],
  ]) if (owns(input, field)) args.push('--' + flag, String(input[field]));
  if (input.intentOnly === true) args.push('--intent-only');
  if (owns(input, 'ownerProof')) args.push('--owner-proof', JSON.stringify(input.ownerProof));
  return args;
}
async function cli(f, input) {
  const result = await runCLI(cliArgs(f, input), { cwd: f.root,
    env: { NOMERA_SHIFT_SESSION_ID: OTHER, NOMERA_SHIFT_AGENT: 'Different environment identity' },
    openStore: f.observedOpen, launchIntent: f.launchIntent, launch: f.launch, inspect: f.inspect });
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  return { value: JSON.parse(result.output), exitCode: result.exitCode };
}
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Intent MCP fixture timed out.')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}
async function mcp(f) {
  const server = createCallerBoundServer({ projectPath: f.root,
    actor: { sessionUuid: f.actor.sessionUuid, name: f.actor.name },
    env: { NOMERA_SHIFT_SESSION_ID: OTHER, NOMERA_SHIFT_AGENT: 'Different environment identity' },
    taskStore: f.observedOpen, taskLaunchIntent: f.launchIntent, taskLaunch: f.launch, taskInspector: f.inspect,
    taskDetailWriter(profile, options) {
      const write = detailWriter(profile, options);
      return value => {
        assert.equal(f.calls.closes, f.calls.opens.length, 'Close the reader before publishing its intent.');
        f.calls.details++;
        return write(value);
      };
    },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair(), frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'owner-start-intent-transport', version: '1' }, { capabilities: {} });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  return async input => {
    await bounded(client.callTool({ name: 'shift_tasks_start', arguments: input }));
    const frame = frames.findLast(value => value.result?.content);
    assert.ok(frame?.result?.content);
    assert.ok(Buffer.byteLength(JSON.stringify(frame), 'utf8') <= 2048);
    return { value: JSON.parse(frame.result.content[0].text), isError: frame.result.isError === true };
  };
}
function expectedIntent(f, input) {
  return { projectId: f.profile.projectId, actor: { ...f.actor }, requestId: input.requestId,
    operation: 'launch', expectedPolicyRevision: input.expectedPolicyRevision,
    operands: { targetId: f.task.id, expectedRevision: input.expectedRevision,
      assignmentId: input.assignmentId, assignmentGeneration: input.assignmentGeneration,
      input: { reservation: {
        projectId: f.profile.projectId, taskId: f.task.id, attemptId: input.attemptId,
        resourceId: f.resourceId, taskRevision: input.expectedRevision, assignmentId: input.assignmentId,
        initiatingSessionId: f.actor.sessionUuid, shiftVersion: VERSION,
        commandRef: input.commandRef, commandDigest: f.commandDigest,
      } } } };
}
function payload(f, value) {
  if (owns(value, 'intent')) return value;
  assert.equal(value.shortened, true);
  assert.match(value.detail, /^details:[0-9a-f-]{36}$/i);
  let offset = 0, text = '';
  for (;;) {
    const page = readDetailPage(f.profile, value.detail, { offset });
    assert.equal(page.ok, true);
    text += page.chunk;
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  return JSON.parse(text);
}
function detailFiles(f) {
  const directory = path.join(f.profile.privateRoot, 'details');
  return fs.existsSync(directory)
    ? fs.readdirSync(directory).filter(name => /^[0-9a-f-]{36}\.json$/i.test(name)) : [];
}
function unchanged(f, input, { ordinary = false } = {}) {
  assert.equal(f.calls.nativeLaunch, 0);
  assert.equal(f.calls.inspect, 0);
  assert.equal(f.calls.launch, ordinary ? 1 : 0);
  if (!ordinary) {
    assert.deepEqual(f.calls.histories, []);
    for (const opened of f.calls.opens) assert.deepEqual(opened, { readOnly: true, initialize: false });
  }
  assert.equal(f.calls.closes, f.calls.opens.length);
  assert.equal(f.native.getRequest(input.requestId), null);
  assert.deepEqual(f.native.getTask(f.task.id), f.taskBefore);
  assert.deepEqual(f.events(), f.eventsBefore);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
  assert.equal(fs.existsSync(path.join(f.root, 'out', 'result.json')), false);
}

for (const route of ['CLI', 'MCP']) {
  for (const policy of [null, 7]) test(route + ' prepares the exact real builder intent with explicit policy ' + policy, async t => {
    const f = fixture(t), input = request(f, { expectedPolicyRevision: policy });
    const response = route === 'CLI' ? await cli(f, input) : await (await mcp(f))(input);
    assert.equal(response.value.ok, true, JSON.stringify(response.value));
    if (route === 'CLI') assert.equal(response.exitCode, 0);
    else assert.equal(response.isError, false);
    assert.equal(response.value.kind, 'task-launch-intent');
    const complete = payload(f, response.value), expected = expectedIntent(f, input);
    assert.deepEqual(complete.intent, expected);
    assert.deepEqual(f.calls.intents, [expected]);
    assert.equal(owns(complete.intent.actor, 'role'), true);
    assert.equal(complete.intent.actor.role, null);
    assert.deepEqual(Object.keys(complete.intent.operands.input.reservation).sort(), [...stableFields].sort());
    assert.equal(f.calls.builds.length, 1);
    assert.equal(f.calls.builds[0].requestId, input.requestId);
    assert.equal(f.calls.builds[0].expectedPolicyRevision, policy);
    assert.equal(owns(f.calls.builds[0], 'ownerProof'), false);
    for (const key of ['committed', 'eventSeq', 'revision', 'observationRef']) assert.equal(owns(complete, key), false);
    unchanged(f, input);
  });

  test(route + ' preserves native request keys in complete prepared intents', async t => {
    const f = fixture(t), call = route === 'CLI' ? input => cli(f, input) : await mcp(f);
    const original = request(f, { expectedPolicyRevision: 7 });
    let prepared = 0;
    for (const [label, requestId] of [
      ['padded Unicode', '  intent-key-ø-😀  '],
      ['129 ASCII units', 'r'.repeat(129)],
      ['200 UTF-16 astral units', '😀'.repeat(100)],
      ['200 escaped UTF-16 units', 'r' + '\u0000'.repeat(199)],
    ]) {
      const input = { ...original, requestId }, captured = structuredClone(input);
      const expected = expectedIntent(f, captured);
      const response = await call(input);
      assert.equal(response.value.ok, true, label + ': ' + JSON.stringify(response.value));
      if (route === 'CLI') assert.equal(response.exitCode, 0, label);
      else assert.equal(response.isError, false, label);
      const complete = payload(f, response.value);
      assert.equal(complete.intent.requestId, requestId, label);
      assert.deepEqual(complete.intent, expected, label);
      assert.deepEqual(input, captured, label + ': preserve the supplied input');
      assert.equal(f.calls.builds.length, ++prepared, label);
      assert.equal(f.calls.intents.length, prepared, label);
      const passed = f.calls.builds.at(-1);
      for (const key of ['requestId', 'attemptId', 'commandRef', 'expectedRevision',
        'assignmentId', 'assignmentGeneration', 'expectedPolicyRevision']) {
        assert.equal(passed[key], captured[key], label + ': original ' + key);
      }
      unchanged(f, captured);
    }
  });

  test(route + ' retains one complete private detail when the real intent exceeds the reply', async t => {
    const f = fixture(t, { large: true }), input = request(f, { expectedPolicyRevision: 7 });
    const response = route === 'CLI' ? await cli(f, input) : await (await mcp(f))(input);
    const expected = expectedIntent(f, input);
    assert.ok(Buffer.byteLength(JSON.stringify({ ok: true, kind: 'task-launch-intent', intent: expected }), 'utf8') > 2048);
    assert.equal(response.value.ok, true, JSON.stringify(response.value));
    assert.equal(owns(response.value, 'intent'), false, 'A compact reply must not contain a partial signing object.');
    assert.equal(response.value.shortened, true);
    assert.deepEqual(payload(f, response.value).intent, expected);
    assert.equal(detailFiles(f).length, 1);
    if (route === 'MCP') assert.equal(f.calls.details, 1);
    assert.deepEqual(f.calls.intents, [expected]);
    unchanged(f, input);
  });

  test(route + ' preserves the complete prepared intent after a read-close failure', async t => {
    const f = fixture(t, { large: true, closeFailure: true }), input = request(f);
    const response = route === 'CLI' ? await cli(f, input) : await (await mcp(f))(input);
    assert.equal(response.value.ok, false);
    assert.equal(response.value.cleanupFailed, true);
    assert.equal(response.value.error?.code, 'STORE_CLOSE_FAILED', JSON.stringify(response.value));
    if (route === 'CLI') assert.equal(response.exitCode, 1);
    else assert.equal(response.isError, true);
    const complete = payload(f, response.value);
    assert.equal(complete.ok, false);
    assert.equal(complete.cleanupFailed, true);
    assert.equal(complete.error?.code, 'STORE_CLOSE_FAILED');
    assert.deepEqual(complete.intent, expectedIntent(f, input));
    assert.equal(detailFiles(f).length, 1);
    if (route === 'MCP') assert.equal(f.calls.details, 1);
    unchanged(f, input);
  });

  test(route + ' refuses omitted signing observations without defaulting or generating request IDs', async t => {
    const f = fixture(t), call = route === 'CLI' ? input => cli(f, input) : await mcp(f);
    const original = request(f);
    for (const missing of ['requestId', 'attemptId', 'commandRef', 'expectedRevision',
      'assignmentId', 'assignmentGeneration', 'expectedPolicyRevision']) {
      const input = { ...original };
      delete input[missing];
      const response = await call(input);
      const code = route === 'MCP' ? 'MCP_INPUT_INVALID'
        : missing === 'expectedPolicyRevision' ? 'ROLE_POLICY_REVISION_REQUIRED' : 'ARGUMENT_MISSING';
      assert.equal(response.value.ok, false);
      assert.equal(response.value.error?.code, code, missing + ': ' + JSON.stringify(response.value));
    }
    assert.deepEqual(f.calls.opens, []);
    assert.deepEqual(f.calls.builds, []);
    unchanged(f, original);
  });

  test(route + ' passes original stale fences to the actual builder without refreshing them', async t => {
    const f = fixture(t), call = route === 'CLI' ? input => cli(f, input) : await mcp(f);
    const original = request(f);
    for (const [extra, code] of [
      [{ expectedRevision: original.expectedRevision + 1 }, 'REVISION_CONFLICT'],
      [{ assignmentGeneration: original.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT'],
      [{ assignmentId: 'different-original-assignment' }, 'STALE_ASSIGNMENT'],
    ]) {
      const input = { ...original, ...extra };
      const response = await call(input);
      assert.equal(response.value.error?.code, code, JSON.stringify(response.value));
      const passed = f.calls.builds.at(-1);
      for (const key of ['requestId', 'expectedRevision', 'assignmentId', 'assignmentGeneration', 'expectedPolicyRevision'])
        assert.equal(passed[key], input[key]);
    }
    assert.deepEqual(f.calls.intents, []);
    unchanged(f, original);
  });

  test(route + ' refuses owner proof combined with unsigned preparation before Store', async t => {
    const f = fixture(t), input = request(f, { ownerProof: { payload: { kind: 'intent' }, signature: 'fixture' } });
    const response = route === 'CLI' ? await cli(f, input) : await (await mcp(f))(input);
    assert.equal(response.value.error?.code, route === 'CLI' ? 'ARGUMENT_INVALID' : 'MCP_INPUT_INVALID');
    assert.deepEqual(f.calls.opens, []);
    assert.deepEqual(f.calls.builds, []);
    unchanged(f, input);
  });

  test(route + ' ordinary start still reaches only the existing launcher refusal', async t => {
    const f = fixture(t), input = request(f, { intentOnly: false });
    f.control.intentMode = false;
    const response = route === 'CLI' ? await cli(f, input) : await (await mcp(f))(input);
    assert.equal(response.value.error?.code, 'PROJECT_OWNER_SIGNATURE_INVALID');
    assert.equal(response.value.effect, 'absent');
    assert.equal(f.calls.builds.length, 0);
    assert.equal(f.calls.opens.length, 1);
    assert.notEqual(f.calls.opens[0].readOnly, true);
    unchanged(f, input, { ordinary: true });
  });
}
