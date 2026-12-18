import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runGameObserver } from '../src/game-observer.mjs';
import { runCLI } from '../src/cli.mjs';

const OWNER = '11111111-1111-4111-8111-111111111111';
const SESSION = '22222222-2222-4222-8222-222222222222';
const CALLER = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'b'.repeat(64);
const ORIGINAL = ['observer_status', 'snapshot', 'story_state'];
const EXTENDED = ['find', 'material', 'bounds', 'memory_owners', 'load_phases', 'shader_programs', 'frame_functions'];
const actor = { sessionUuid: CALLER, name: 'observer-extended-fixture' };
const normal = [
  ['find', { scene: 'hall', name: 'door', material: 'wood', limit: 8, offset: Number.MAX_SAFE_INTEGER },
    ['--scene', 'hall', '--name', 'door', '--material', 'wood', '--limit', '8', '--offset', String(Number.MAX_SAFE_INTEGER)]],
  ['material', { id: 'authored-material', scene: 'hall' }, ['--id', 'authored-material', '--scene', 'hall']],
  ['bounds', { id: 'authored-object', scene: 'hall' }, ['--id', 'authored-object', '--scene', 'hall']],
  ['memory_owners', { owner: 'renderer-tag', limit: 8, offset: 4096 }, ['--owner-tag', 'renderer-tag', '--limit', '8', '--offset', '4096']],
  ['load_phases', { limit: 8, offset: 4096 }, ['--limit', '8', '--offset', '4096']],
  ['shader_programs', { name: 'authored-shader', limit: 8, offset: 4096 }, ['--name', 'authored-shader', '--limit', '8', '--offset', '4096']],
  ['frame_functions', { limit: 8, offset: 4096 }, ['--limit', '8', '--offset', '4096']],
];

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-observer-extended-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const directory of ['.nomera-shift', 'artifacts', 'descriptors']) fs.mkdirSync(path.join(root, directory));
  const descriptorFile = path.join(root, 'descriptors', 'synthetic.observer.json');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const expectedSession = { pid: 23456, owner: OWNER, label: 'synthetic-extended', sessionId: SESSION };
  const descriptor = { version: 2, role: 'observer', readOnly: true, ...expectedSession,
    port: 23456, token: TOKEN, host: '127.0.0.1', endpoint: '/observe', createdUTC: new Date().toISOString() };
  const profile = { schemaVersion: 1, projectId: 'observer-extended-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['artifacts'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: { observer: { protocol: 'ordinary-v2', descriptorFile, allowedRoots: [path.dirname(descriptorFile)],
      expectedSession: { ...expectedSession }, commands: [...ORIGINAL, ...EXTENDED] } } };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  save();
  fs.writeFileSync(descriptorFile, JSON.stringify(descriptor));
  return { root, descriptorFile, profile, expectedSession, save,
    noTaskStore: () => assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false) };
}
async function withFetch(handler, work) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return handler(url, options);
  };
  try { return await work(calls); }
  finally { globalThis.fetch = original; }
}
const reply = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const forbiddenFetch = () => { throw new Error('Fixture must not dispatch.'); };
function request(call, command, args, expectedSession) {
  assert.equal(call.url, 'http://127.0.0.1:23456/observe');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.redirect, 'error');
  assert.deepEqual(JSON.parse(call.options.body), { command, args, expectedSession });
}
function observed(value, command) {
  assert.equal(value.kind, 'game-observer-result');
  assert.equal(value.command, command);
  assert.equal(value.readOnly, true);
  assert.equal(value.requestAttempted, true);
  assert.equal(value.responseReceived, true);
  assert.equal(value.responseBodyReceived, true);
  assert.equal(value.identityEvidence, 'descriptor-and-request');
  assert.equal(value.cacheFreshness, 'unreported');
  assert.equal(value.actionEffect, 'unverified');
  assert.equal(value.nativeOwnershipVerified, false);
  assert.equal(value.processIdentityVerified, false);
  assert.equal(value.retryOperation, false);
}
async function refusal(promise, code = 'GAME_OBSERVER_ARGUMENTS_INVALID') {
  await assert.rejects(promise, error => {
    assert.equal(error.name, 'ShiftError');
    assert.equal(error.code, code);
    assert.equal(error.details.requestAttempted, false);
    assert.equal(error.details.responseReceived, false);
    assert.equal(error.details.responseBodyReceived, false);
    assert.equal(error.details.retryOperation, false);
    return true;
  });
}
function cliRefusal(result, code) {
  assert.equal(result.exitCode, 1, result.output);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  const value = JSON.parse(result.output);
  if (code) assert.equal(value.error.code, code);
  assert.equal(value.requestAttempted, false);
  assert.equal(value.responseReceived, false);
  assert.equal(value.responseBodyReceived, false);
  assert.equal(value.retryOperation, false);
}

test('seven explicitly configured reads send exact schema boundaries to the same admitted observer endpoint', async t => {
  const f = fixture(t);
  const cases = [
    ['find', { scene: 's'.repeat(256), name: 'n'.repeat(200), material: 'm'.repeat(200), limit: 8, offset: Number.MAX_SAFE_INTEGER }],
    ['material', { id: 'Ł'.repeat(256), scene: 's'.repeat(256) }],
    ['bounds', { id: 'i'.repeat(256), scene: 's'.repeat(256) }],
    ['memory_owners', { owner: 'o'.repeat(128), limit: 8, offset: 4096 }],
    ['load_phases', { limit: 8, offset: 4096 }],
    ['shader_programs', { name: 'n'.repeat(128), limit: 8, offset: 4096 }],
    ['frame_functions', { limit: 8, offset: 4096 }],
  ];
  await withFetch((_url, options) => reply({ ok: true, fixtureCommand: JSON.parse(options.body).command }), async calls => {
    for (const [command, args] of cases) {
      const result = await runGameObserver(f.root, command, args, { actor });
      assert.equal(result.exitCode, 0);
      observed(result.value, command);
      assert.deepEqual(result.value.result, { ok: true, fixtureCommand: command });
      assert.equal(result.value.reportedAgentSessionUid, CALLER);
      assert.equal(result.value.recordedSession.owner, OWNER);
      request(calls.at(-1), command, args, f.expectedSession);
    }
    assert.equal(calls.length, 7, 'one request for each independently requested command');
    assert.deepEqual(cases.map(([command]) => command), EXTENDED);
    f.noTaskStore();
  });
});

test('strict required fields, string lengths and distinct page bounds reject invalid reads before dispatch', async t => {
  const f = fixture(t);
  await withFetch(forbiddenFetch, async calls => {
    const invalid = [
      ['find', { scene: '' }], ['find', { name: '' }], ['find', { material: '' }],
      ['find', { scene: 's'.repeat(257) }], ['find', { name: 'n'.repeat(201) }],
      ['find', { material: 'm'.repeat(201) }], ['find', { offset: Number.MAX_SAFE_INTEGER + 1 }],
      ['find', { offset: -1 }], ['find', { offset: 0.5 }], ['find', { offset: '0' }],
      ['find', { limit: 0 }], ['find', { limit: 9 }], ['find', { id: 'not-a-find-filter' }],
      ['memory_owners', { owner: 'o'.repeat(129) }], ['memory_owners', { owner: 0 }],
      ['shader_programs', { name: 'n'.repeat(129) }], ['shader_programs', { name: null }],
    ];
    for (const command of ['material', 'bounds']) invalid.push(
      [command, {}], [command, { id: '' }], [command, { id: undefined }],
      [command, { id: 1 }], [command, { id: 'i'.repeat(257) }],
      [command, { id: 'id', scene: '' }], [command, { id: 'id', scene: 's'.repeat(257) }],
      [command, { id: 'id', limit: 1 }], [command, { id: 'id', offset: 0 }],
    );
    for (const command of ['memory_owners', 'load_phases', 'shader_programs', 'frame_functions']) invalid.push(
      [command, { limit: 0 }], [command, { limit: 9 }], [command, { limit: 1.5 }],
      [command, { offset: -1 }], [command, { offset: 4097 }], [command, { offset: Number.MAX_SAFE_INTEGER }],
    );
    for (const command of ['load_phases', 'frame_functions']) invalid.push(
      [command, { scene: 'hall' }], [command, { owner: 'tag' }], [command, { name: 'name' }],
    );
    for (const [command, input] of invalid) await refusal(runGameObserver(f.root, command, input));
    assert.equal(calls.length, 0);
    f.noTaskStore();
  });
});

test('logical owner tags, empty optional filters and absent page values do not change native identity or add defaults', async t => {
  const f = fixture(t);
  const cases = [
    ['memory_owners', { owner: 'renderer-tag' }], ['memory_owners', { owner: '', limit: 1, offset: 0 }],
    ['memory_owners', {}], ['shader_programs', { name: '' }], ['shader_programs', {}],
    ['load_phases', {}], ['frame_functions', {}], ['find', {}],
    ['find', { scene: 's', name: 'n', material: 'm', limit: 1, offset: 0 }],
    ['material', { id: ' ', scene: ' ' }], ['bounds', { id: '0' }],
  ];
  // This is synthetic authored data, not a claim about a live diagnostic schema.
  const data = { ok: true, fixtureDiagnostics: { owner: 'renderer-tag', bytes: 0 } };
  await withFetch(() => reply(data), async calls => {
    for (const [command, args] of cases) {
      const result = await runGameObserver(f.root, command, args, { actor });
      observed(result.value, command);
      assert.deepEqual(result.value.result, data);
      assert.equal(result.value.recordedSession.owner, OWNER);
      assert.equal(result.value.reportedAgentSessionUid, CALLER);
      request(calls.at(-1), command, args, f.expectedSession);
    }
    const before = calls.length;
    await refusal(runGameObserver(f.root, 'memory_owners', { owner: 'renderer-tag' }, { owner: CALLER }),
      'GAME_OBSERVER_OPTIONS_INVALID');
    await refusal(runGameObserver(f.root, 'memory_owners', { owner: 'renderer-tag', expectedSession: { owner: CALLER } }));
    assert.equal(calls.length, before);
    assert.equal(calls.length, cases.length);
    assert.equal(f.profile.game.observer.expectedSession.owner, OWNER);
    f.noTaskStore();
  });
});

test('each new command needs explicit current policy and owner routes, costs and control gates remain unavailable', async t => {
  const f = fixture(t);
  f.profile.game.observer.commands = [...ORIGINAL];
  f.save();
  await withFetch(() => reply({ ok: true }), async calls => {
    for (const [command, args] of normal) {
      await refusal(runGameObserver(f.root, command, args), 'GAME_OBSERVER_COMMAND_NOT_ALLOWED');
    }
    assert.equal(calls.length, 0);
    f.profile.game.observer.commands = ['find'];
    f.save();
    const enabled = await runGameObserver(f.root, 'find', {});
    observed(enabled.value, 'find');
    await refusal(runGameObserver(f.root, 'material', { id: 'id' }), 'GAME_OBSERVER_COMMAND_NOT_ALLOWED');
    for (const command of ['move', 'capture', 'undo', 'redo', 'object_cost', 'frame_cost', 'observer_pause', 'observer_resume', 'observer_gate_status', 'memory']) {
      await refusal(runGameObserver(f.root, command), 'GAME_OBSERVER_COMMAND_UNKNOWN');
    }
    assert.equal(calls.length, 1);
    request(calls[0], 'find', {}, f.expectedSession);
    f.noTaskStore();
  });
});

test('retained diagnostics preserve zero, null, false and absent values without synthesizing fresh measurements', async t => {
  const f = fixture(t);
  const data = { ok: true, fixtureDiagnostics: {
    bytes: 0, milliseconds: 0, peakBytes: null, active: false, rows: [], samples: [{ value: 0, missing: null }],
  } };
  await withFetch(() => reply(data), async calls => {
    for (const command of ['memory_owners', 'load_phases', 'shader_programs', 'frame_functions']) {
      const result = await runGameObserver(f.root, command);
      observed(result.value, command);
      assert.deepEqual(result.value.result, data);
      assert.equal(result.value.resultRedacted, false);
      assert.equal(Object.hasOwn(result.value.result.fixtureDiagnostics, 'fps'), false);
      assert.equal(Object.hasOwn(result.value.result.fixtureDiagnostics, 'sampleTime'), false);
    }
    assert.equal(calls.length, 4);
    f.noTaskStore();
  });
});

test('all seven CLI routes preserve API request parity and map owner-tag only into the logical filter', async t => {
  const f = fixture(t);
  await withFetch(() => reply({ ok: true, fixtureValue: 0 }), async calls => {
    for (const [command, args, argv] of normal) {
      const result = await runCLI(['game', 'observer', command, '--project', f.root,
        ...argv, '--agent-id', CALLER], { env: {} });
      assert.equal(result.exitCode, 0, result.output);
      assert.ok(Buffer.byteLength(result.output) <= 2048);
      const value = JSON.parse(result.output);
      observed(value, command);
      assert.deepEqual(value.result, { ok: true, fixtureValue: 0 });
      assert.equal(value.recordedSession.owner, OWNER);
      assert.equal(value.reportedAgentSessionUid, CALLER);
      request(calls.at(-1), command, args, f.expectedSession);
      assert.equal(Object.hasOwn(JSON.parse(calls.at(-1).options.body).args, 'owner-tag'), false);
    }
    assert.equal(calls.length, 7);
    f.noTaskStore();
  });
});

test('extended CLI refuses raw native owner and configuration overrides without dispatch', async t => {
  const f = fixture(t);
  await withFetch(forbiddenFetch, async calls => {
    for (const [command, _args, argv] of normal) {
      const result = await runCLI(['game', 'observer', command, '--project', f.root, ...argv, '--owner', OWNER], { env: {} });
      cliRefusal(result, 'GAME_OBSERVER_ARGUMENTS_INVALID');
    }
    for (const [command, argv] of [
      ['find', ['--owner-tag', 'renderer-tag']],
      ['material', ['--id', 'id', '--limit', '1']],
      ['bounds', ['--id', 'id', '--offset', '0']],
      ['memory_owners', ['--owner-tag', 'renderer-tag', '--session-id', SESSION]],
      ['memory_owners', ['--owner-tag', 'renderer-tag', '--descriptor-file', f.descriptorFile]],
      ['load_phases', ['--pid', '23456']],
      ['shader_programs', ['--module', 'private-module']],
      ['frame_functions', ['--config', 'private-config']],
      ['find', ['--offset', String(Number.MAX_SAFE_INTEGER + 1)]],
    ]) {
      const result = await runCLI(['game', 'observer', command, '--project', f.root, ...argv], { env: {} });
      cliRefusal(result, 'GAME_OBSERVER_ARGUMENTS_INVALID');
    }
    for (const command of ['object_cost', 'frame_cost', 'move', 'capture', 'observer_pause', 'observer_resume', 'observer_gate_status']) {
      cliRefusal(await runCLI(['game', 'observer', command, '--project', f.root], { env: {} }),
        'GAME_OBSERVER_COMMAND_UNKNOWN');
    }
    assert.equal(calls.length, 0);
    f.noTaskStore();
  });
});
