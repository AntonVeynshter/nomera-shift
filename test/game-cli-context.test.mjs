// Real temporary module provider and actual filesystem boundaries; no live game.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runGameCLI } from '../src/game-cli.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'game-cli-context-fixture' };
const digest = value => createHash('sha256').update(value).digest('hex');

function fixture(t, { large = false, code = 0 } = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-game-cli-context-')));
  const privateRoot = path.join(root, '.nomera-shift'), artifacts = path.join(root, 'artifacts');
  fs.mkdirSync(privateRoot);
  fs.mkdirSync(artifacts);
  const key = 'gameCLIContext_' + randomUUID().replaceAll('-', '');
  const state = { stages: [], options: null, args: null };
  globalThis[key] = state;
  t.after(() => { delete globalThis[key]; fs.rmSync(root, { recursive: true, force: true }); });
  const providerFile = path.join(root, 'provider.mjs');
  const parseFile = path.join(root, 'parse.json'), responseFile = path.join(root, 'response.json');
  const log = path.join(root, 'calls.jsonl'), effectFile = path.join(artifacts, 'effect.txt');
  const response = { code, text: large ? 'Complete saved observation. '.repeat(180) : 'One actual fixture result.',
    structuredContent: { sessionId: 'game-cli-context-session', fixtureEffect: 'recorded', ready: true } };
  const source = [
    "import fs from 'node:fs';",
    'const state = globalThis[' + JSON.stringify(key) + '];',
    "state.stages.push('import');",
    'export const gameProviderApiVersion = 1;',
    'export function createGameProvider(options) {',
    " state.options=options; state.stages.push('factory'); const c=options.configuration;",
    " const invalid=()=>{throw Object.assign(new Error('Fixture arguments invalid'),{code:'GAME_ARGUMENTS_INVALID'});};",
    ' return {',
    '  parse(operation,argv) {',
    "   state.stages.push('parse');",
    "   if(JSON.parse(fs.readFileSync(c.parseFile,'utf8')).schema!=='game-cli-context')invalid();",
    "   const map={'--agent-id':'agentId','--session-id':'sessionId','--action':'action'}, args={};",
    '   if(!Array.isArray(argv)||argv.length%2)invalid();',
    "   for(let i=0;i<argv.length;i+=2){const name=map[argv[i]];if(!name||Object.hasOwn(args,name))invalid();args[name]=argv[i+1];}",
    '   return args;',
    '  },',
    '  validate(operation,args) {',
    "   state.stages.push('validate');",
    "   if(operation!=='input'||!args||Object.keys(args).some(k=>!['agentId','sessionId','action'].includes(k)))invalid();",
    '   return {...args};',
    '  },',
    "  describe() { state.stages.push('describe'); return []; },",
    '  execute(operation,args) {',
    "   state.stages.push('execute'); state.args={...args};",
    "   fs.appendFileSync(c.log,JSON.stringify({operation,args})+'\\n');",
    "   fs.writeFileSync(c.effectFile,operation+' '+args.action);",
    "   return JSON.parse(fs.readFileSync(c.responseFile,'utf8'));",
    '  },',
    ' };',
    '}',
  ].join('\n');
  fs.writeFileSync(providerFile, source);
  fs.writeFileSync(parseFile, JSON.stringify({ schema: 'game-cli-context' }));
  fs.writeFileSync(responseFile, JSON.stringify(response));
  const profileFile = path.join(privateRoot, 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'game-cli-context-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['artifacts'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: { adapter: 'module', module: 'provider.mjs', sha256: digest(source),
      operations: ['input'], configuration: { log, effectFile, parseFile, responseFile } },
  }));
  const detailsRoot = path.join(privateRoot, 'details');
  return { root, privateRoot, artifacts, providerFile, parseFile, responseFile, profileFile,
    detailsRoot, state, response, effectFile,
    calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
    call: context => runGameCLI({
      positional: ['game', 'input'],
      flags: { project: root, 'agent-id': actor.sessionUuid, agent: actor.name,
        'session-id': 'game-cli-context-session', action: 'record' },
    }, { cwd: root, env: {}, operationContext: context }),
  };
}

function budget() {
  let elapsed = 0, expiredChecks = 0;
  const context = createExecutionContext({ deadlineMs: 1000 }, {
    now() { if (elapsed >= 1000) expiredChecks += 1; return elapsed; },
  });
  return { context, expire() { elapsed = 1000; },
    get expired() { return elapsed >= 1000; }, get expiredChecks() { return expiredChecks; } };
}

// Every observed operation calls the real filesystem first. The hook advances
// only the original request clock after the selected operation has returned.
function monitor(f, clock, after = () => {}) {
  const undo = [], descriptors = new Map(), events = [];
  const fileOf = value => typeof value === 'number' ? descriptors.get(value)
    : typeof value === 'string' ? path.resolve(value) : undefined;
  const note = (kind, file) => {
    if (file === f.root || file?.startsWith(f.root + path.sep))
      events.push({ kind, file, expired: clock.expired });
  };
  const replace = (object, name, make) => {
    const original = object[name];
    object[name] = make(original);
    undo.unshift(() => { object[name] = original; });
  };
  for (const name of ['existsSync', 'lstatSync', 'statSync', 'fstatSync', 'readSync', 'readFileSync',
    'mkdirSync', 'writeFileSync', 'appendFileSync', 'writeSync', 'fsyncSync', 'renameSync',
    'unlinkSync', 'openSync', 'closeSync']) replace(fs, name, original => function (...args) {
    const file = fileOf(args[name === 'renameSync' ? 1 : 0]);
    note(name, file);
    const result = original.apply(this, args);
    if (name === 'openSync' && file) descriptors.set(result, file);
    if (name === 'closeSync') descriptors.delete(args[0]);
    after(name, file, result);
    return result;
  });
  replace(fs.realpathSync, 'native', original => function (...args) {
    const file = fileOf(args[0]);
    note('realpathSync.native', file);
    const result = original.apply(this, args);
    after('realpathSync.native', file, result);
    return result;
  });
  return { events, descriptors,
    get late() { return events.filter(event => event.expired && event.kind !== 'closeSync'); },
    count(kind, file) { return events.filter(event => event.kind === kind && event.file === file).length; },
    restore() { for (const restore of undo.splice(0)) restore(); },
  };
}

function noTaskStorage(f) {
  assert.equal(fs.existsSync(path.join(f.privateRoot, 'coordination.sqlite')), false);
  assert.equal(fs.existsSync(path.join(f.privateRoot, 'tasks.sqlite')), false);
}

function assertExecutedOnce(f) {
  assert.equal(f.calls().length, 1);
  assert.equal(fs.readFileSync(f.effectFile, 'utf8'), 'input record');
  assert.deepEqual(f.state.args, {
    sessionId: 'game-cli-context-session', action: 'record', agentId: actor.sessionUuid,
  });
  assert.deepEqual(Object.keys(f.state.options).sort(), ['configuration', 'projectId', 'projectRoot']);
  assert.equal(Object.hasOwn(f.state.options, 'operationContext'), false);
  noTaskStorage(f);
}

test('Game CLI keeps the original budget after actual provider pin close', async t => {
  const f = fixture(t), clock = budget();
  let pinCloses = 0;
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'closeSync' && file === f.providerFile && ++pinCloses === 1) clock.expire();
  });
  let result;
  try { result = await f.call(clock.context); } finally { trace.restore(); }
  const value = JSON.parse(result.output);
  t.diagnostic(JSON.stringify({ code: value.error?.code ?? null, effects: f.calls().length,
    providerStages: f.state.stages, pinCloses, lateIO: trace.late.length }));
  assert.equal(pinCloses, 1, 'The original clock expires after one actual module pin close.');
  assert.equal(result.exitCode, 1);
  assert.equal(value.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(value.providerCalled, false);
  assert.equal(value.retryOperation, false);
  assert.deepEqual(f.state.stages, []);
  assert.equal(f.calls().length, 0);
  assert.equal(fs.existsSync(f.effectFile), false);
  assert.deepEqual(trace.late, []);
  assert.equal(trace.descriptors.size, 0);
  assert.ok(clock.expiredChecks > 0);
  noTaskStorage(f);
});

test('Game CLI expiry during actual provider parse read prevents validate and execute', async t => {
  const f = fixture(t), clock = budget();
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'readFileSync' && file === f.parseFile) clock.expire();
  });
  let result;
  try { result = await f.call(clock.context); } finally { trace.restore(); }
  const value = JSON.parse(result.output);
  assert.equal(trace.count('readFileSync', f.parseFile), 1);
  assert.equal(result.exitCode, 1);
  assert.equal(value.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(value.providerCalled, false);
  assert.equal(value.retryOperation, false);
  assert.deepEqual(f.state.stages, ['import', 'factory', 'parse']);
  assert.equal(f.calls().length, 0);
  assert.equal(fs.existsSync(f.effectFile), false);
  assert.deepEqual(trace.late, []);
  assert.equal(trace.descriptors.size, 0);
  assert.ok(clock.expiredChecks > 0);
  noTaskStorage(f);
});

for (const code of [0, 7]) {
  test(`Game CLI retains the complete late small provider result and exit ${code}`, async t => {
    const f = fixture(t, { code }), clock = budget();
    const trace = monitor(f, clock, (kind, file) => {
      if (kind === 'readFileSync' && file === f.responseFile) clock.expire();
    });
    let result;
    try { result = await f.call(clock.context); } finally { trace.restore(); }
    assert.equal(clock.expired, true);
    assert.equal(result.exitCode, code);
    assert.deepEqual(JSON.parse(result.output), {
      ok: code === 0, kind: 'game-result', projectId: 'game-cli-context-fixture',
      operation: 'input', provider: 'module', text: f.response.text,
      result: f.response.structuredContent,
    });
    assert.deepEqual(result.content, []);
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    assertExecutedOnce(f);
    assert.deepEqual(trace.late, []);
    assert.equal(fs.existsSync(f.detailsRoot), false);
  });
}

test('Game CLI cannot refresh an expired completed result budget to publish details', async t => {
  const f = fixture(t, { large: true }), clock = budget();
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'readFileSync' && file === f.responseFile) clock.expire();
  });
  let result;
  try { result = await f.call(clock.context); } finally { trace.restore(); }
  const value = JSON.parse(result.output);
  assert.equal(clock.expired, true);
  assert.equal(result.exitCode, 1);
  assert.equal(value.error.code, 'GAME_RESULT_OUTPUT_FAILED');
  assert.equal(value.providerCalled, true);
  assert.equal(value.operationOutcome, 'provider-returned-output-unavailable');
  assert.equal(value.retryOperation, false);
  assert.equal(Object.hasOwn(value, 'gameDetail'), false);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assertExecutedOnce(f);
  assert.equal(fs.existsSync(f.detailsRoot), false);
  assert.deepEqual(trace.late, []);
  assert.ok(clock.expiredChecks > 0);
});

test('Game CLI with live budget publishes a complete large result once', async t => {
  const f = fixture(t, { large: true }), clock = budget();
  const result = await f.call(clock.context);
  const value = JSON.parse(result.output);
  assert.equal(result.exitCode, 0);
  assert.match(value.detail, /^details:[0-9a-f-]{36}$/);
  assert.equal(value.shortened, true);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assert.deepEqual(fs.readdirSync(f.detailsRoot), [value.detail.slice(8) + '.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.detailsRoot, value.detail.slice(8) + '.json'), 'utf8')), {
    ok: true, kind: 'game-result', projectId: 'game-cli-context-fixture',
    operation: 'input', provider: 'module', text: f.response.text, result: f.response.structuredContent,
  });
  assertExecutedOnce(f);
});

function detailFixture(f) {
  const reference = 'details:' + randomUUID();
  fs.mkdirSync(f.detailsRoot);
  const file = path.join(f.detailsRoot, reference.slice(8) + '.json');
  const bytes = Buffer.from(JSON.stringify({ note: 'Observed detail page. '.repeat(100) }), 'utf8');
  fs.writeFileSync(file, bytes);
  return { reference, file, bytes,
    call: context => runGameCLI({ positional: ['game', 'details', reference], flags: { project: f.root } },
      { cwd: f.root, env: {}, operationContext: context }),
  };
}

test('Game CLI detail reader closes a descriptor acquired as the original budget expires without reading it', async t => {
  const f = fixture(t), d = detailFixture(f), clock = budget();
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'openSync' && file === d.file) clock.expire();
  });
  let result;
  try { result = await d.call(clock.context); } finally { trace.restore(); }
  const value = JSON.parse(result.output);
  assert.equal(result.exitCode, 1);
  assert.equal(value.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(value.providerCalled, false);
  assert.equal(value.retryOperation, false);
  assert.equal(trace.count('openSync', d.file), 1);
  assert.equal(trace.count('readSync', d.file), 0);
  assert.equal(trace.count('fstatSync', d.file), 0);
  assert.equal(trace.count('closeSync', d.file), 1);
  assert.deepEqual(trace.late, []);
  assert.equal(trace.descriptors.size, 0);
  assert.ok(clock.expiredChecks > 0);
  assert.deepEqual(fs.readFileSync(d.file), d.bytes);
  assert.deepEqual(f.state.stages, []);
  noTaskStorage(f);
});

test('Game CLI retains an actual detail page read as its original budget expires', async t => {
  const f = fixture(t), d = detailFixture(f), clock = budget();
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'readSync' && file === d.file) clock.expire();
  });
  let result;
  try { result = await d.call(clock.context); } finally { trace.restore(); }
  assert.equal(clock.expired, true);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.output), {
    ok: true, kind: 'detail-page', detail: d.reference, offset: 0,
    nextOffset: 512, totalBytes: d.bytes.length, chunk: d.bytes.subarray(0, 512).toString('utf8'),
  });
  assert.equal(trace.count('readSync', d.file), 1);
  assert.equal(trace.count('closeSync', d.file), 1);
  assert.deepEqual(trace.late, []);
  assert.equal(trace.descriptors.size, 0);
  assert.deepEqual(fs.readFileSync(d.file), d.bytes);
  assert.deepEqual(f.state.stages, []);
  noTaskStorage(f);
});
