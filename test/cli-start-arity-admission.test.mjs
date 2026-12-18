import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { initializeProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { runCLI } from '../src/cli.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const unchanged = {
  opens: 0, closes: 0, launches: 0, mode: 'delete',
  sidecars: [], sidecarsAfterProbe: [],
  bytePins: { database: true, profile: true, command: true, payload: true },
  logicalEqual: true, operations: false,
};

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-start-arity-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const initial = initializeProject(root, { id: 'start-arity-admission', artifactRoots: ['.'] });
  const payloadFile = path.join(root, 'payload.mjs');
  fs.writeFileSync(payloadFile, "throw new Error('A refused start must not launch its payload.');\n");
  const commandFile = path.join(root, 'command.json');
  const command = Buffer.from(JSON.stringify({
    schemaVersion: 1, executable: process.execPath, args: [payloadFile], cwd: '.',
    artifacts: ['artifact.txt'], resultRef: 'artifact.txt',
  }) + '\n');
  fs.writeFileSync(commandFile, command);
  const config = JSON.parse(fs.readFileSync(initial.profileFile, 'utf8'));
  config.runner = { adapter: 'local', commands: { 'command.json': sha(command) } };
  fs.writeFileSync(initial.profileFile, JSON.stringify(config) + '\n');
  const profile = loadProject(root), settings = taskStoreOptions(profile);
  assert.equal(settings.adapter, 'sqlite');
  const actor = { sessionUuid: randomUUID(), name: 'Start arity fixture holder' };
  const seedRequests = [];
  const seedRequest = () => {
    const requestId = randomUUID();
    seedRequests.push(requestId);
    return requestId;
  };
  const seed = openStore({ ...settings, initialize: true });
  let task;
  try {
    const created = seed.createTask({
      id: 'start-arity-admission', title: 'Refuse malformed start operands',
      acceptance: { criterion: {
        type: 'sha256', artifact: 'artifact.txt', expectedSha256: sha('No refused launch.'),
      } },
    }, { actor, requestId: seedRequest() });
    task = seed.getTask(created.target.id);
    seed.claimTask(task.id, {}, {
      actor, requestId: seedRequest(), expectedRevision: task.revision,
      assignmentId: null, assignmentGeneration: task.assignmentGeneration,
    });
    task = seed.getTask(task.id);
    assert.equal(task.assignment.holder.sessionUuid, actor.sessionUuid);
  } finally { seed.close(); }
  const cold = new DatabaseSync(settings.dbPath);
  try { assert.equal(cold.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
  finally { cold.close(); }

  const sidecars = () => ['-wal', '-shm', '-journal']
    .filter(suffix => fs.existsSync(settings.dbPath + suffix));
  const inspect = requestId => {
    const reader = openStore({ ...settings, readOnly: true });
    try {
      return {
        task: reader.getTask(task.id),
        events: reader.events({ taskId: task.id, limit: 1000 }),
        receipts: [...seedRequests, requestId]
          .map(id => ({ requestId: id, value: reader.getRequest(id) })),
      };
    } finally { reader.close(); }
  };
  const files = {
    database: settings.dbPath, profile: initial.profileFile,
    command: commandFile, payload: payloadFile,
  };
  const calls = { opens: 0, closes: 0, launches: 0 };
  let launchContext;
  const before = requestId => {
    assert.deepEqual(sidecars(), []);
    const logical = inspect(requestId);
    assert.equal(logical.receipts.at(-1).value, null);
    return {
      logical,
      bytes: Object.fromEntries(Object.entries(files).map(([name, file]) => [name, fs.readFileSync(file)])),
    };
  };
  const observe = (requestId, previous) => {
    const afterSidecars = sidecars();
    const bytePins = Object.fromEntries(Object.entries(files)
      .map(([name, file]) => [name, fs.readFileSync(file).equals(previous.bytes[name])]));
    const probe = new DatabaseSync(settings.dbPath, { readOnly: true });
    let mode;
    try { mode = probe.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { probe.close(); }
    const logical = inspect(requestId);
    return {
      ...calls, mode, sidecars: afterSidecars, sidecarsAfterProbe: sidecars(),
      bytePins, logicalEqual: isDeepStrictEqual(logical, previous.logical),
      operations: fs.existsSync(path.join(root, '.nomera-shift', 'operations')),
    };
  };
  const call = async (requestId, options = {}) => {
    const commandRef = Object.hasOwn(options, 'command') ? options.command : 'command.json';
    const attempt = Object.hasOwn(options, 'attempt') ? options.attempt : 'start-arity-attempt';
    const fences = {
      revision: String(task.revision), assignment: task.assignment.id,
      generation: String(task.assignmentGeneration), ...options.fences,
    };
    const argv = [
      'task', 'start', ...(options.operands ?? [task.id]),
      '--project', root, '--agent-id', options.agentId ?? actor.sessionUuid,
      '--agent', actor.name, '--request-id', requestId,
      ...Object.entries(fences).filter(([, value]) => value !== undefined)
        .flatMap(([name, value]) => ['--' + name, value]),
    ];
    for (const [name, value] of [['--command', commandRef], ['--attempt', attempt]]) {
      if (value !== undefined) argv.push(name, value);
    }
    const result = await runCLI(argv, {
      cwd: root, env: {},
      openStore(options) {
        calls.opens++;
        assert.notEqual(options.readOnly, true, 'Count the ordinary mutable Store boundary.');
        const store = openStore(options), close = store.close.bind(store);
        store.close = (...args) => {
          const value = close(...args);
          calls.closes++;
          return value;
        };
        return store;
      },
      async launch({ expectedRevision, assignmentId, assignmentGeneration }) {
        launchContext = { expectedRevision, assignmentId, assignmentGeneration };
        calls.launches++;
        throw new Error('Invalid start operands reached launch.');
      },
    });
    return { result, reply: JSON.parse(result.output) };
  };
  return { task, before, observe, call, launchContext: () => launchContext };
}

for (const arity of ['missing', 'extra']) {
  for (const malformedFences of [false, true]) {
    test('start arity admission refuses ' + arity + ' operands with ' +
      (malformedFences ? 'malformed' : 'valid') + ' fences before SQLite', async t => {
      const f = fixture(t), requestId = randomUUID(), before = f.before(requestId);
      const { result, reply } = await f.call(requestId, {
        operands: arity === 'extra' ? [f.task.id, 'extra'] : [],
        ...(malformedFences ? {
          fences: { revision: 'broken', assignment: 'x'.repeat(201), generation: 'broken' },
        } : {}),
      });
      const observed = f.observe(requestId, before);
      t.diagnostic('Start arity admission ' + JSON.stringify({ arity, malformedFences, ...observed }));
      assert.equal(result.exitCode, 1, result.output);
      assert.equal(reply.error?.code, 'ARGUMENT_INVALID', result.output);
      assert.equal(reply.error?.message, 'The command requires the task ID.', result.output);
      assert.equal(reply.requestId, requestId);
      assert.deepEqual(observed, unchanged);
    });
  }
}

for (const scenario of [
  { name: 'missing command', command: undefined, field: 'command', code: 'ARGUMENT_MISSING' },
  { name: 'empty command', command: '', field: 'command', code: 'ARGUMENT_MISSING' },
  { name: 'missing attempt', attempt: undefined, field: 'attempt', code: 'ARGUMENT_MISSING' },
  { name: 'empty attempt', attempt: '', field: 'attempt', code: 'ARGUMENT_MISSING' },
  { name: 'malformed nonempty attempt', attempt: 'bad attempt', field: 'attempt', code: 'ARGUMENT_INVALID' },
]) {
  test('start arity admission preserves ' + scenario.name + ' refusal before arity', async t => {
    const f = fixture(t), requestId = randomUUID(), before = f.before(requestId);
    const { result, reply } = await f.call(requestId, { ...scenario, operands: [] });
    const observed = f.observe(requestId, before);
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(reply.error?.code, scenario.code, result.output);
    assert.match(reply.error.message, new RegExp(scenario.field, 'i'));
    assert.equal(reply.requestId, requestId);
    assert.deepEqual(observed, unchanged);
  });
}

test('start arity admission preserves actor identity refusal before arity', async t => {
  const f = fixture(t), requestId = randomUUID(), before = f.before(requestId);
  const { result, reply } = await f.call(requestId, { operands: [], agentId: 'invalid-actor' });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(reply.error?.code, 'AGENT_ID_REQUIRED', result.output);
  assert.equal(reply.requestId, requestId);
  assert.deepEqual(f.observe(requestId, before), unchanged);
});

test('start arity admission preserves output identity budget refusal before arity', async t => {
  const f = fixture(t), requestId = 'r' + '\u0001'.repeat(199), taskId = 't' + '\u0001'.repeat(199);
  const before = f.before(requestId);
  const { result, reply } = await f.call(requestId, {
    operands: [taskId, 'extra'], command: undefined, attempt: 'bad attempt',
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(reply.kind, 'task-operation-control-refusal', result.output);
  assert.equal(reply.error?.code, 'OUTPUT_ID_BUDGET_EXCEEDED', result.output);
  assert.equal(reply.requestId, requestId);
  assert.equal(reply.taskId, taskId);
  assert.equal(reply.dispatched, false);
  assert.equal(reply.effect, 'absent');
  assert.equal(Object.hasOwn(reply, 'committed'), false);
  assert.deepEqual(f.observe(requestId, before), unchanged);
});

for (const scenario of [
  { field: 'revision', value: 'broken', message: '--revision must be an integer.' },
  { field: 'assignment', value: 'x'.repeat(201), message: 'assignment must be nonblank and contain at most 200 UTF-16 code units.' },
  { field: 'generation', value: 'broken', message: '--generation must be an integer.' },
]) {
  test('start explicit fences reject malformed ' + scenario.field + ' before SQLite', async t => {
    const f = fixture(t), requestId = randomUUID(), before = f.before(requestId);
    const { result, reply } = await f.call(requestId, { fences: { [scenario.field]: scenario.value } });
    const observed = f.observe(requestId, before);
    t.diagnostic('Start fence admission ' + JSON.stringify({ field: scenario.field, ...observed }));
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(reply.error?.code, 'ARGUMENT_INVALID', result.output);
    assert.equal(reply.error?.message, scenario.message, result.output);
    assert.equal(reply.requestId, requestId);
    assert.deepEqual(observed, unchanged);
  });
}

const brokenFences = { revision: 'broken', assignment: 'x'.repeat(201), generation: 'broken' };
for (const scenario of [
  { name: 'task ID before fences', options: { operands: [' '] },
    code: 'ARGUMENT_INVALID', message: 'task ID must be nonblank and contain at most 200 UTF-16 code units.' },
  { name: 'revision before assignment and generation', options: {},
    code: 'ARGUMENT_INVALID', message: '--revision must be an integer.' },
  { name: 'assignment before generation', options: { fences: { revision: '2' } },
    code: 'ARGUMENT_INVALID', message: 'assignment must be nonblank and contain at most 200 UTF-16 code units.' },
  { name: 'command before fences', options: { command: undefined },
    code: 'ARGUMENT_MISSING', field: 'command' },
  { name: 'attempt before fences', options: { attempt: 'bad attempt' },
    code: 'ARGUMENT_INVALID', field: 'attempt' },
  { name: 'actor before fences', options: { agentId: 'invalid-actor' },
    code: 'AGENT_ID_REQUIRED' },
]) {
  test('start explicit fences preserve ' + scenario.name, async t => {
    const f = fixture(t), requestId = randomUUID(), before = f.before(requestId);
    const { result, reply } = await f.call(requestId, {
      ...scenario.options, fences: { ...brokenFences, ...scenario.options.fences },
    });
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(reply.error?.code, scenario.code, result.output);
    if (scenario.message) assert.equal(reply.error?.message, scenario.message, result.output);
    if (scenario.field) assert.match(reply.error?.message, new RegExp(scenario.field, 'i'));
    assert.equal(reply.requestId, requestId);
    assert.deepEqual(f.observe(requestId, before), unchanged);
  });
}

test('start explicit fences preserve output budget before malformed coordinates', async t => {
  const f = fixture(t), requestId = 'r' + '\u0001'.repeat(199), taskId = 't' + '\u0001'.repeat(199);
  const before = f.before(requestId);
  const { result, reply } = await f.call(requestId, {
    operands: [taskId], fences: brokenFences,
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(reply.error?.code, 'OUTPUT_ID_BUDGET_EXCEEDED', result.output);
  assert.equal(reply.dispatched, false);
  assert.equal(reply.effect, 'absent');
  assert.deepEqual(f.observe(requestId, before), unchanged);
});

for (const supplied of [true, false]) {
  test('start explicit fences preserve ' + (supplied ? 'valid explicit' : 'omitted') + ' coordinates at launch boundary', async t => {
    const f = fixture(t), requestId = randomUUID(), before = f.before(requestId);
    const { result } = await f.call(requestId, supplied ? {} : {
      fences: { revision: undefined, assignment: undefined, generation: undefined },
    });
    const observed = f.observe(requestId, before);
    assert.equal(observed.opens, 1, result.output);
    assert.equal(observed.closes, 1, result.output);
    assert.equal(observed.launches, 1, result.output);
    assert.deepEqual(f.launchContext(), {
      expectedRevision: f.task.revision, assignmentId: f.task.assignment.id,
      assignmentGeneration: f.task.assignmentGeneration,
    });
    assert.equal(observed.operations, false);
    assert.equal(observed.bytePins.payload, true);
  });
}
