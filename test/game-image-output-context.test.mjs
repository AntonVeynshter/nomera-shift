import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import * as actualGame from '../src/game.mjs';
import { runGameImageOutput } from '../src/game-image-output.mjs';
import { runGameCLI } from '../src/game-cli.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';

const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'image-context-fixture' };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const pngBytes = Buffer.from(PNG, 'base64');
const digest = value => createHash('sha256').update(value).digest('hex');
const image = { type: 'image', mimeType: 'image/png', data: PNG };
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion = 1;',
  'export function createGameProvider({configuration:c}) {',
  " const invalid=()=>{throw Object.assign(new Error('fixture arguments invalid'),{code:'GAME_ARGUMENTS_INVALID'});};",
  ' const validate=(operation,args)=>{',
  "  if(!['capture','observe'].includes(operation)||!args||Object.keys(args).some(k=>!['agentId','sessionId'].includes(k)))invalid();",
  '  return {...args};',
  ' };',
  ' return {validate,describe(){return [];},',
  '  parse(operation,argv){',
  "   const map={'--agent-id':'agentId','--session-id':'sessionId'},args={};",
  '   if(!Array.isArray(argv)||argv.length%2)invalid();',
  "   for(let i=0;i<argv.length;i+=2){const key=map[argv[i]];if(!key||Object.hasOwn(args,key)||typeof argv[i+1]!=='string')invalid();args[key]=argv[i+1];}",
  '   return validate(operation,args);',
  '  },',
  '  async execute(operation,args){',
  "   fs.appendFileSync(c.log,JSON.stringify({operation,args})+'\\n');",
  "   return JSON.parse(fs.readFileSync(c.responseFile,'utf8'));",
  '  },',
  ' };',
  '}',
].join('\n');

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-image-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift'), artifacts = path.join(root, 'artifacts');
  fs.mkdirSync(privateRoot);
  fs.mkdirSync(artifacts);
  fs.writeFileSync(path.join(root, 'provider.mjs'), providerSource);
  const response = { code: 0, text: 'One actual captured frame.\n',
    structuredContent: { sessionId: 'image-context-session', frameRecorded: true }, content: [image] };
  const responseFile = path.join(root, 'response.json'), log = path.join(root, 'calls.jsonl');
  fs.writeFileSync(responseFile, JSON.stringify(response));
  const profileFile = path.join(privateRoot, 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'image-context-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['artifacts'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: { adapter: 'module', module: 'provider.mjs', sha256: digest(providerSource),
      operations: ['capture', 'observe'], configuration: { log, responseFile } },
  }));
  const output = path.join(artifacts, 'frame.png');
  const input = { sessionId: 'image-context-session', agentId: actor.sessionUuid };
  return {
    root, privateRoot, profileFile, responseFile, response, output, input,
    calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
    call: context => runGameImageOutput(root, 'capture', input, { actor, file: output, operationContext: context }),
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

// This monitor delegates every operation to the real filesystem. It only
// advances the original clock after a selected actual operation has returned.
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
    'mkdirSync', 'writeFileSync', 'appendFileSync', 'writeSync', 'fsyncSync', 'renameSync', 'unlinkSync',
    'openSync', 'closeSync']) replace(fs, name, original => function (...args) {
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
  for (const name of ['open', 'lstat', 'stat', 'realpath', 'readFile', 'writeFile', 'mkdir', 'rename', 'unlink'])
    replace(fsp, name, original => async function (...args) {
      const file = fileOf(args[name === 'rename' ? 1 : 0]);
      note('fsp.' + name, file);
      const result = await original.apply(this, args);
      after('fsp.' + name, file, result);
      if (name !== 'open' || file !== f.output) return result;
      return new Proxy(result, { get(handle, key) {
        const value = Reflect.get(handle, key, handle);
        if (typeof value !== 'function') return value;
        return async (...values) => {
          const kind = 'handle.' + String(key);
          note(kind, file);
          const completed = await value.apply(handle, values);
          after(kind, file, completed);
          return completed;
        };
      } });
    });
  return {
    events, descriptors,
    get late() { return events.filter(event => event.expired && !['closeSync', 'handle.close'].includes(event.kind)); },
    count(kind, file = f.output) { return events.filter(event => event.kind === kind && event.file === file).length; },
    restore() { for (const restore of undo.splice(0)) restore(); },
  };
}

function receiptOf(result, state) {
  const receipt = result.receipt;
  assert.equal(receipt.kind, 'game-image-output');
  assert.equal(receipt.artifact.state, state);
  assert.equal(receipt.artifact.readbackVerified, false);
  assert.equal(receipt.retryOperation, false);
  assert.equal(receipt.visualAcceptance, false);
  assert.equal(receipt.error.cause ?? receipt.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(result.exitCode, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(receipt) + '\n') <= 2048);
  return receipt;
}
function received(f, result, state) {
  const receipt = receiptOf(result, state);
  assert.equal(receipt.requestAttempted, true);
  assert.equal(receipt.providerCalled, true);
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(receipt.providerExitCode, 0);
  assert.equal(receipt.artifact.path, f.output);
  assert.equal(result.value.text, f.response.text);
  assert.deepEqual(result.value.result, f.response.structuredContent);
  assert.deepEqual(result.content, [image]);
  assert.equal(f.calls().length, 1);
  assert.equal(fs.existsSync(path.join(f.privateRoot, 'coordination.sqlite')), false);
  return receipt;
}
function retainedImage(f, result) {
  const receipt = received(f, result, 'PARTIAL');
  assert.deepEqual(receipt.image, { mimeType: 'image/png', bytes: pngBytes.length, sha256: digest(pngBytes) });
  assert.deepEqual(fs.readFileSync(f.output), pngBytes);
  assert.match(receipt.detail, /^details:[a-f0-9-]{36}$/);
  const detail = path.join(f.privateRoot, 'details', receipt.detail.slice('details:'.length) + '.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(detail, 'utf8')), result.value);
  return receipt;
}

test('image output refuses an expired original context before filesystem or provider work', async t => {
  const f = fixture(t), clock = budget();
  clock.expire();
  const trace = monitor(f, clock);
  let result;
  try { result = await f.call(clock.context); }
  finally { trace.restore(); }
  const receipt = receiptOf(result, 'NOT_SAVED');
  assert.equal(receipt.requestAttempted, false);
  assert.equal(receipt.providerCalled, false);
  assert.equal(receipt.providerResponseReceived, false);
  assert.equal(receipt.detail, null);
  assert.deepEqual(trace.events, []);
  assert.ok(clock.expiredChecks > 0);
  assert.equal(f.calls().length, 0);
  assert.deepEqual(fs.readdirSync(f.privateRoot), ['profile.json']);
  assert.equal(fs.existsSync(f.output), false);
});

test('image output expiry during the actual profile read closes only its descriptor and stops', async t => {
  const f = fixture(t), clock = budget();
  let profileReads = 0;
  const trace = monitor(f, clock, (kind, file, value) => {
    if (kind === 'readSync' && file === f.profileFile && value > 0) {
      profileReads += 1;
      if (profileReads === 1) clock.expire();
    }
  });
  let result;
  try { result = await f.call(clock.context); }
  finally { trace.restore(); }
  const receipt = receiptOf(result, 'NOT_SAVED');
  assert.equal(profileReads, 1, 'Expiry follows a real profile read, before another read or metadata check.');
  assert.equal(receipt.requestAttempted, false);
  assert.equal(receipt.providerCalled, false);
  assert.equal(receipt.detail, null);
  assert.deepEqual(trace.late, []);
  assert.equal(trace.count('closeSync', f.profileFile), 1);
  assert.equal(trace.descriptors.size, 0);
  assert.equal(f.calls().length, 0);
  assert.deepEqual(fs.readdirSync(f.privateRoot), ['profile.json']);
  assert.equal(fs.existsSync(f.output), false);
});

test('image output forwards the identical context to the actual game service and retains its expired return', async t => {
  const f = fixture(t), clock = budget(), calls = [];
  let completed, result;
  const nativeMock = t.mock.module('../src/game.mjs', { namedExports: {
    ...actualGame,
    async runGameCommand(project, operation, input, options) {
      calls.push(options);
      completed = await actualGame.runGameCommand(project, operation, input, options);
      return completed;
    },
  } });
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'readFileSync' && file === f.responseFile) clock.expire();
  });
  try {
    const url = new URL('../src/game-image-output.mjs', import.meta.url);
    url.searchParams.set('original-image-context', randomUUID());
    const fresh = await import(url.href);
    result = await fresh.runGameImageOutput(f.root, 'capture', f.input,
      { actor, file: f.output, operationContext: clock.context });
  } finally { trace.restore(); nativeMock.restore(); }
  assert.equal(calls.length, 1, 'The wrapper delegates to one real configured provider execution.');
  assert.equal(calls[0].operationContext, clock.context);
  assert.deepEqual(calls[0].actor, actor);
  const receipt = received(f, result, 'NOT_SAVED');
  assert.deepEqual(result.value, completed.value);
  assert.equal(receipt.detail, null);
  assert.ok(clock.expiredChecks > 0);
  assert.deepEqual(trace.late, []);
  assert.equal(trace.count('fsp.open'), 0);
  assert.deepEqual(fs.readdirSync(f.privateRoot), ['profile.json']);
  assert.equal(fs.existsSync(f.output), false);
});

// This uses the already existing public CLI context option. On the old source
// the CLI silently drops it and writes a SAVED image after the clock expires;
// this is a behavioral baseline, independently of the new native option.
test('CLI image output stops after its real provider returns on the original expired context', async t => {
  const f = fixture(t), clock = budget();
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'readFileSync' && file === f.responseFile) clock.expire();
  });
  let cli;
  try {
    cli = await runGameCLI({
      positional: ['game', 'capture'],
      flags: { project: f.root, 'session-id': f.input.sessionId, 'agent-id': actor.sessionUuid,
        agent: actor.name, 'image-output': f.output },
    }, { cwd: f.root, env: {}, operationContext: clock.context });
  } finally { trace.restore(); }
  assert.equal(cli.exitCode, 1, cli.output);
  assert.ok(Buffer.byteLength(cli.output) <= 2048);
  const receipt = receiptOf({ receipt: JSON.parse(cli.output), exitCode: cli.exitCode }, 'NOT_SAVED');
  assert.equal(receipt.providerCalled, true);
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(receipt.providerExitCode, 0);
  assert.equal(receipt.detail, null);
  assert.equal(receipt.artifact.path, f.output);
  assert.deepEqual(cli.content, [image]);
  assert.equal(f.calls().length, 1);
  assert.deepEqual(f.calls()[0].args, f.input);
  assert.ok(clock.expiredChecks > 0, 'The CLI must forward its original context into image delivery.');
  assert.deepEqual(trace.late, []);
  assert.equal(trace.count('fsp.open'), 0);
  assert.deepEqual(fs.readdirSync(f.privateRoot), ['profile.json']);
  assert.equal(fs.existsSync(f.output), false);
});

test('image write expiry retains real bytes as PARTIAL with one cleanup close and no later verification', async t => {
  const f = fixture(t), clock = budget();
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'handle.writeFile' && file === f.output) clock.expire();
  });
  let result;
  try { result = await f.call(clock.context); }
  finally { trace.restore(); }
  retainedImage(f, result);
  assert.equal(trace.count('fsp.open'), 1);
  assert.equal(trace.count('handle.writeFile'), 1);
  assert.equal(trace.count('handle.sync'), 0);
  assert.equal(trace.count('handle.read'), 0);
  assert.equal(trace.count('handle.close'), 1);
  assert.equal(trace.events.filter(event => event.kind === 'handle.close' && event.expired).length, 1);
  assert.deepEqual(trace.late, []);
  assert.ok(clock.expiredChecks > 0);
});

test('image expiry after actual readback and close retains known facts without post-close policy IO or retry', async t => {
  const f = fixture(t), clock = budget();
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'handle.close' && file === f.output) clock.expire();
  });
  let result;
  try { result = await f.call(clock.context); }
  finally { trace.restore(); }
  // Path/policy verification remains after close, so a saved/readback-qualified
  // receipt would claim more than this completed sequence established.
  retainedImage(f, result);
  assert.equal(trace.count('fsp.open'), 1);
  assert.equal(trace.count('handle.writeFile'), 1);
  assert.equal(trace.count('handle.sync'), 1);
  assert.ok(trace.count('handle.read') > 0, 'Actual file readback took place before expiry.');
  assert.equal(trace.count('handle.close'), 1, 'Already closed handles must not be closed again during recovery.');
  assert.deepEqual(trace.late, []);
  assert.ok(clock.expiredChecks > 0);
});


test('image profile read expiry remains primary when its actual cleanup close also reports failure', async t => {
  const f = fixture(t), clock = budget();
  const trace = monitor(f, clock, (kind, file, value) => {
    if (kind === 'readSync' && file === f.profileFile && value > 0) clock.expire();
    if (kind === 'closeSync' && file === f.profileFile && clock.expired)
      throw Object.assign(new Error('Actual descriptor closed; acknowledgement unavailable.'), { code: 'EIO' });
  });
  let result;
  try { result = await f.call(clock.context); }
  finally { trace.restore(); }
  const receipt = receiptOf(result, 'NOT_SAVED');
  assert.equal(receipt.requestAttempted, false);
  assert.equal(receipt.providerCalled, false);
  assert.equal(receipt.detail, null);
  assert.equal(trace.count('closeSync', f.profileFile), 1);
  assert.equal(trace.descriptors.size, 0, 'The real descriptor was closed before its acknowledgement failed.');
  assert.deepEqual(trace.late, []);
  assert.equal(f.calls().length, 0);
  assert.deepEqual(fs.readdirSync(f.privateRoot), ['profile.json']);
  assert.equal(fs.existsSync(f.output), false);
});


test('image detail publication expiry keeps its actual immutable reference and starts no image write', async t => {
  const f = fixture(t), clock = budget();
  let published;
  const trace = monitor(f, clock, (kind, file) => {
    if (kind === 'renameSync' && path.dirname(file) === path.join(f.privateRoot, 'details') && file.endsWith('.json')) {
      published = file;
      clock.expire();
    }
  });
  let result;
  try { result = await f.call(clock.context); }
  finally { trace.restore(); }
  const receipt = received(f, result, 'NOT_SAVED');
  assert.ok(published, 'The real immutable payload rename completed before expiry.');
  assert.equal(receipt.detail, 'details:' + path.basename(published, '.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(published, 'utf8')), result.value);
  assert.equal(trace.count('fsp.open'), 0);
  assert.equal(fs.existsSync(f.output), false);
  assert.deepEqual(trace.late, [{ kind: 'unlinkSync', file: published + '.lock', expired: true }],
    'Only cleanup of this publication reservation is allowed after expiry.');
  assert.equal(fs.existsSync(published + '.lock'), false);
});

async function boundedMcp(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Image context MCP fixture timed out.')), 15000);
  })]); }
  finally { clearTimeout(timer); }
}

for (const era of ['legacy', 'modern']) test(era + ' MCP forwards its original context to the actual native image exporter', async t => {
  const f = fixture(t), clock = budget(), entries = [], frames = [];
  const server = createCallerBoundServer({
    projectPath: f.root, env: {}, actor,
    createOperationContext: () => clock.context,
    async gameImageOutput(project, operation, input, options) {
      assert.equal(options.operationContext, clock.context);
      assert.deepEqual(options.actor, actor);
      assert.equal(project.root, f.root);
      const entry = { operation, input, options };
      entries.push(entry);
      entry.result = await runGameImageOutput(project, operation, input, options);
      return entry.result;
    },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const reply = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'image-context', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  let trace, response;
  try {
    await boundedMcp(client.connect(wire));
    assert.equal(client.getProtocolEra(), era);
    trace = monitor(f, clock, (kind, file) => {
      if (kind === 'readFileSync' && file === f.responseFile) clock.expire();
    });
    await boundedMcp(client.callTool({ name: 'shift_game_image_output',
      arguments: { operation: 'capture', input: f.input, file: f.output } }));
    response = frames.findLast(frame => frame.result?.content);
  } finally {
    trace?.restore();
    try { await boundedMcp(client.close()); }
    finally {
      try { await boundedMcp(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  }
  assert.equal(entries.length, 1, 'One request invokes one actual native exporter.');
  assert.deepEqual(entries[0].input, f.input);
  const receipt = received(f, entries[0].result, 'NOT_SAVED');
  assert.ok(response);
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, true);
  assert.equal(response.result.content.length, 1, 'Image export delivers its receipt; the returned image is not previewed.');
  assert.equal(response.result.content[0].type, 'text');
  assert.deepEqual(JSON.parse(response.result.content[0].text), receipt);
  assert.ok(Buffer.byteLength(JSON.stringify(response) + '\n') <= 2048);
  assert.ok(Buffer.byteLength(JSON.stringify({ content: response.result.content, isError: true }) + '\n') <= 1792);
  assert.deepEqual(trace.late, []);
  assert.equal(receipt.detail, null);
  assert.equal(fs.existsSync(f.output), false);
  assert.deepEqual(fs.readdirSync(f.privateRoot), ['profile.json']);
});
