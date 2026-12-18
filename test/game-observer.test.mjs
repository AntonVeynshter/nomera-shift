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
const OTHER = '44444444-4444-4444-8444-444444444444';
const TOKEN = 'a'.repeat(64);
const COMMANDS = ['observer_status', 'snapshot', 'story_state'];
const actor = { sessionUuid: CALLER, name: 'observer-fixture' };
const PRIVATE = 'PRIVATE_OBSERVER_MESSAGE';

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-observer-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const descriptors = path.join(root, 'descriptors');
  const outside = path.join(root, 'outside');
  for (const directory of ['.nomera-shift', 'artifacts', 'descriptors', 'outside']) fs.mkdirSync(path.join(root, directory));
  const descriptorFile = path.join(descriptors, 'synthetic.observer.json');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const expectedSession = { pid: 12345, owner: OWNER, label: 'synthetic-native', sessionId: SESSION };
  const descriptor = { version: 2, role: 'observer', readOnly: true, ...expectedSession,
    port: 12345, token: TOKEN, host: '127.0.0.1', endpoint: '/observe',
    createdUTC: new Date().toISOString(), expiresUTC: new Date(Date.now() + 60000).toISOString() };
  const profile = { schemaVersion: 1, projectId: 'observer-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['artifacts'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: { observer: { protocol: 'ordinary-v2', descriptorFile, allowedRoots: [descriptors],
      expectedSession: { ...expectedSession }, commands: [...COMMANDS] } } };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  const saveDescriptor = () => fs.writeFileSync(descriptorFile, JSON.stringify(descriptor));
  save();
  saveDescriptor();
  return { root, descriptors, outside, descriptorFile, profileFile, profile, descriptor,
    expectedSession, save, saveDescriptor,
    status: (extra = {}) => ({ ok: true, role: 'observer', readOnly: true, ...expectedSession, ...extra }),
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
const jsonReply = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json' },
});
const forbiddenFetch = () => { throw new Error('Fixture must not dispatch.'); };

function qualifiers(value) {
  assert.equal(value.readOnly, true);
  assert.equal(value.cacheFreshness, 'unreported');
  assert.equal(value.actionEffect, 'unverified');
  assert.equal(value.nativeOwnershipVerified, false);
  assert.equal(value.processIdentityVerified, false);
  assert.equal(value.retryOperation, false);
}
function observed(value) {
  assert.equal(value.kind, 'game-observer-result');
  assert.equal(value.requestAttempted, true);
  assert.equal(value.responseReceived, true);
  assert.equal(value.responseBodyReceived, true);
  qualifiers(value);
  assert.ok(Number.isFinite(Date.parse(value.observation.requestedAt)));
  assert.ok(Date.parse(value.observation.respondedAt) >= Date.parse(value.observation.requestedAt));
}
async function refusal(promise, code, { request = false, response = false, body = false, phase } = {}) {
  let caught;
  await assert.rejects(promise, error => {
    caught = error;
    assert.equal(error.name, 'ShiftError');
    assert.equal(error.code, code);
    assert.equal(error.details.requestAttempted, request);
    assert.equal(error.details.responseReceived, response);
    assert.equal(error.details.responseBodyReceived, body);
    assert.equal(error.details.retryOperation, false);
    if (phase) assert.equal(error.details.phase, phase);
    assert.equal(Object.hasOwn(error.details, 'result'), false);
    const exposed = JSON.stringify({ message: error.message, details: error.details });
    assert.equal(exposed.includes(TOKEN), false);
    assert.equal(exposed.includes(PRIVATE), false);
    return true;
  });
  return caught;
}
function wire(call) {
  assert.equal(call.url, 'http://127.0.0.1:12345/observe');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.redirect, 'error');
  const headers = new Headers(call.options.headers);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('authorization'), 'Bearer ' + TOKEN);
  assert.ok(call.options.signal instanceof AbortSignal);
  return JSON.parse(call.options.body);
}
function streamedReply(chunks) {
  const state = { reads: 0, cancels: 0, releases: 0 };
  return { state, response: { ok: true, status: 200, body: { getReader() {
    return {
      async read() {
        const index = state.reads++;
        return index < chunks.length ? { done: false, value: chunks[index] } : { done: true };
      },
      async cancel() { state.cancels += 1; },
      releaseLock() { state.releases += 1; },
    };
  } } } };
}

test('capabilities require current configuration but neither descriptor access nor a task helper', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.descriptorFile);
  await withFetch(forbiddenFetch, async calls => {
    const result = await runGameObserver(f.root, 'capabilities');
    assert.equal(result.exitCode, 0);
    assert.equal(result.value.kind, 'game-observer-capabilities');
    assert.deepEqual(result.value.commands, COMMANDS);
    assert.equal(result.value.requestAttempted, false);
    assert.equal(result.value.responseReceived, false);
    assert.equal(result.value.responseBodyReceived, false);
    assert.equal(result.value.nativeAcceptance, false);
    assert.equal(result.value.nativeOwnershipVerified, false);
    assert.equal(result.value.processIdentityVerified, false);
    assert.equal(JSON.stringify(result.value).includes(f.descriptorFile), false);
    assert.equal(calls.length, 0);
    f.noTaskStore();
  });
});

test('status makes one exact observer request and keeps caller attribution separate from recorded owner', async t => {
  const f = fixture(t);
  const reply = f.status({ observerEnabled: true });
  await withFetch(() => jsonReply(reply), async calls => {
    const result = await runGameObserver(f.root, 'observer_status', {}, { actor });
    assert.equal(result.exitCode, 0);
    observed(result.value);
    assert.equal(result.value.identityEvidence, 'descriptor-and-status-reply');
    assert.deepEqual(result.value.result, reply);
    assert.equal(result.value.resultRedacted, false);
    assert.equal(result.value.reportedAgentSessionUid, CALLER);
    for (const [key, value] of Object.entries(f.expectedSession)) assert.equal(result.value.recordedSession[key], value);
    assert.equal(result.value.recordedSession.createdUTC, f.descriptor.createdUTC);
    assert.notEqual(result.value.recordedSession.owner, CALLER);
    assert.equal(calls.length, 1);
    assert.deepEqual(wire(calls[0]), { command: 'observer_status', args: {}, expectedSession: f.expectedSession });
    assert.equal(JSON.stringify(result.value).includes(TOKEN), false);
    f.noTaskStore();
  });
});

test('snapshot and story inputs preserve their strict schemas without claiming cached state is fresh or effective', async t => {
  const f = fixture(t);
  const snapshot = { scene: 's'.repeat(256) };
  const story = { keys: ['chapter', 'room'], prefix: '', limit: 8, offset: 4096 };
  const reply = { ok: true, cached: true, frame: 17, cacheAgeMs: 1200, authored: { doorOpen: true } };
  await withFetch(() => jsonReply(reply), async calls => {
    for (const [command, args] of [['snapshot', snapshot], ['story_state', story]]) {
      const result = await runGameObserver(f.root, command, args);
      observed(result.value);
      assert.equal(result.value.identityEvidence, 'descriptor-and-request');
      assert.deepEqual(result.value.result, reply);
      assert.equal(Object.hasOwn(result.value, 'reportedAgentSessionUid'), false);
    }
    assert.equal(calls.length, 2, 'one request for each separately requested read');
    assert.deepEqual(wire(calls[0]), { command: 'snapshot', args: snapshot, expectedSession: f.expectedSession });
    assert.deepEqual(wire(calls[1]), { command: 'story_state', args: story, expectedSession: f.expectedSession });
    f.noTaskStore();
  });
});

test('missing, disabled and malformed current policy refuses before any request', async t => {
  await withFetch(forbiddenFetch, async calls => {
    const absent = fixture(t);
    delete absent.profile.game.observer;
    absent.save();
    await refusal(runGameObserver(absent.root, 'snapshot'), 'GAME_OBSERVER_NOT_CONFIGURED');
    const disabled = fixture(t);
    disabled.profile.game.observer.commands = [];
    disabled.save();
    await refusal(runGameObserver(disabled.root, 'snapshot'), 'GAME_OBSERVER_COMMAND_NOT_ALLOWED');
    await refusal(runGameObserver(disabled.root, 'move'), 'GAME_OBSERVER_COMMAND_UNKNOWN');
    for (const change of [
      observer => { observer.protocol = 'owner-v1'; },
      observer => { observer.descriptorFile = 'relative.json'; },
      observer => { observer.allowedRoots = []; },
      observer => { observer.allowedRoots = ['relative']; },
      observer => { observer.expectedSession.owner = 'not-a-uuid'; },
      observer => { observer.expectedSession.extra = true; },
      observer => { observer.commands = ['snapshot', 'snapshot']; },
      observer => { observer.commands = ['move']; },
      observer => { observer.timeoutMs = 249; },
      observer => { observer.timeoutMs = 25001; },
      observer => { observer.ownerOverride = OWNER; },
    ]) {
      const f = fixture(t);
      change(f.profile.game.observer);
      f.save();
      await refusal(runGameObserver(f.root, 'snapshot'), 'GAME_OBSERVER_PROFILE_INVALID');
      f.noTaskStore();
    }
    const identity = fixture(t);
    await refusal(runGameObserver({ root: identity.root, projectId: 'different-project' }, 'snapshot'), 'GAME_PROJECT_CHANGED');
    assert.equal(calls.length, 0);
  });
});

test('input bounds and caller configuration overrides are rejected with zero dispatch', async t => {
  const f = fixture(t);
  await withFetch(forbiddenFetch, async calls => {
    for (const [command, input] of [
      ['observer_status', { scene: 'room' }],
      ['capabilities', { command: 'snapshot' }],
      ['snapshot', { scene: '' }], ['snapshot', { scene: 's'.repeat(257) }],
      ['snapshot', { descriptorFile: f.descriptorFile }], ['snapshot', { owner: OWNER }],
      ['snapshot', { sessionId: SESSION }], ['snapshot', { module: 'anything' }],
      ['snapshot', { port: 12345 }], ['snapshot', { scene: undefined }],
      ['story_state', { keys: 'chapter' }], ['story_state', { keys: [''] }],
      ['story_state', { keys: ['k'.repeat(129)] }], ['story_state', { keys: Array(9).fill('k') }],
      ['story_state', { prefix: 'p'.repeat(129) }],
      ['story_state', { limit: 0 }], ['story_state', { limit: 9 }],
      ['story_state', { offset: -1 }], ['story_state', { offset: 4097 }],
      ['story_state', { offset: 0.5 }], ['snapshot', []], ['snapshot', null],
    ]) await refusal(runGameObserver(f.root, command, input), 'GAME_OBSERVER_ARGUMENTS_INVALID');
    const disguised = { prefix: 'authored' };
    Object.defineProperty(disguised, 'toJSON', { value: () => ({ owner: OWNER }), enumerable: false });
    await refusal(runGameObserver(f.root, 'story_state', disguised), 'GAME_OBSERVER_ARGUMENTS_INVALID');
    for (const options of [{ descriptorFile: f.descriptorFile }, { owner: OWNER }, { timeoutMs: 250 }, { fetch: forbiddenFetch }]) {
      await refusal(runGameObserver(f.root, 'snapshot', {}, options), 'GAME_OBSERVER_OPTIONS_INVALID');
    }
    await refusal(runGameObserver(f.root, 'snapshot', {}, { actor: { sessionUuid: 'bad' } }), 'AGENT_ID_REQUIRED');
    assert.equal(calls.length, 0);
    f.noTaskStore();
  });
});

test('expired, non-observer and mismatched descriptors grant no request', async t => {
  await withFetch(forbiddenFetch, async calls => {
    for (const [change, code] of [
      [descriptor => { descriptor.expiresUTC = '2000-01-01T00:00:00.000Z'; }, 'GAME_OBSERVER_DESCRIPTOR_EXPIRED'],
      [descriptor => { descriptor.expiresUTC = null; }, 'GAME_OBSERVER_DESCRIPTOR_INVALID'],
      [descriptor => { descriptor.expiresUTC = ''; }, 'GAME_OBSERVER_DESCRIPTOR_INVALID'],
      [descriptor => { descriptor.version = 1; }, 'GAME_OBSERVER_DESCRIPTOR_INVALID'],
      [descriptor => { descriptor.role = 'owner'; }, 'GAME_OBSERVER_DESCRIPTOR_INVALID'],
      [descriptor => { descriptor.readOnly = false; }, 'GAME_OBSERVER_DESCRIPTOR_INVALID'],
      [descriptor => { descriptor.host = 'example.invalid'; }, 'GAME_OBSERVER_DESCRIPTOR_INVALID'],
      [descriptor => { descriptor.endpoint = '/tool'; }, 'GAME_OBSERVER_DESCRIPTOR_INVALID'],
      [descriptor => { descriptor.token = 'A'.repeat(64); }, 'GAME_OBSERVER_DESCRIPTOR_INVALID'],
      [descriptor => { descriptor.createdUTC = 'invalid-time'; }, 'GAME_OBSERVER_DESCRIPTOR_INVALID'],
      [descriptor => { descriptor.sessionId = OTHER; }, 'GAME_OBSERVER_SESSION_MISMATCH'],
      [descriptor => { descriptor.owner = CALLER; }, 'GAME_OBSERVER_SESSION_MISMATCH'],
    ]) {
      const f = fixture(t);
      change(f.descriptor);
      f.saveDescriptor();
      await refusal(runGameObserver(f.root, 'snapshot'), code);
    }
    assert.equal(calls.length, 0);
  });
});

test('descriptor roots and ancestor symlinks are enforced without opening a network connection', async t => {
  await withFetch(forbiddenFetch, async calls => {
    const outside = fixture(t);
    outside.profile.game.observer.allowedRoots = [outside.outside];
    outside.save();
    await refusal(runGameObserver(outside.root, 'snapshot'), 'GAME_OBSERVER_PATH_DENIED');
    const linked = fixture(t);
    const actual = path.join(linked.root, 'real-descriptors');
    fs.renameSync(linked.descriptors, actual);
    fs.symlinkSync(actual, linked.descriptors, process.platform === 'win32' ? 'junction' : 'dir');
    await refusal(runGameObserver(linked.root, 'snapshot'), 'GAME_OBSERVER_PATH_DENIED');
    assert.equal(calls.length, 0);
  });
});

test('profile revocation, descriptor changes and expiry during the request discard the returned result', async t => {
  for (const mode of ['profile', 'descriptor', 'expired']) {
    const f = fixture(t);
    const originalNow = Date.now;
    try {
      await withFetch(() => {
        if (mode === 'profile') {
          f.profile.game.observer.commands = [];
          f.save();
        } else if (mode === 'descriptor') fs.appendFileSync(f.descriptorFile, ' ');
        else Date.now = () => Date.parse(f.descriptor.expiresUTC) + 1;
        return jsonReply({ ok: true, payload: PRIVATE });
      }, async calls => {
        const code = { profile: 'GAME_PROFILE_CHANGED', descriptor: 'GAME_OBSERVER_DESCRIPTOR_CHANGED',
          expired: 'GAME_OBSERVER_DESCRIPTOR_EXPIRED' }[mode];
        await refusal(runGameObserver(f.root, 'snapshot'), code,
          { request: true, response: true, body: true, phase: 'post-observation' });
        assert.equal(calls.length, 1);
        assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
        f.noTaskStore();
      });
    } finally { Date.now = originalNow; }
  }
});

test('HTTP refusal, unavailable transport and the configured timeout stay bounded and never retry', async t => {
  for (const status of [200, 409]) {
    const f = fixture(t);
    await withFetch(() => jsonReply({ ok: false, code: 'OBSERVERS_PAUSED', message: PRIVATE + ' ' + TOKEN }, status), async calls => {
      await refusal(runGameObserver(f.root, 'snapshot'), 'OBSERVERS_PAUSED',
        { request: true, response: true, body: true });
      assert.equal(calls.length, 1);
    });
  }
  const offline = fixture(t);
  await withFetch(() => { throw new Error(PRIVATE + ' ' + TOKEN); }, async calls => {
    await refusal(runGameObserver(offline.root, 'snapshot'), 'GAME_OBSERVER_UNAVAILABLE', { request: true, phase: 'request' });
    assert.equal(calls.length, 1);
  });
  const timed = fixture(t);
  timed.profile.game.observer.timeoutMs = 250;
  timed.save();
  let signal;
  await withFetch((_url, options) => new Promise((_resolve, reject) => {
    signal = options.signal;
    const fallback = setTimeout(() => reject(new Error('Fixture timeout signal was not delivered.')), 2000);
    const abort = () => { clearTimeout(fallback); reject(signal.reason); };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }), async calls => {
    await refusal(runGameObserver(timed.root, 'snapshot'), 'GAME_OBSERVER_TIMEOUT', { request: true, phase: 'request' });
    assert.equal(signal.aborted, true);
    assert.equal(calls.length, 1);
  });
});

test('the 2000-byte wire limit accepts its exact boundary and rejects incomplete or malformed responses once', async t => {
  const overhead = Buffer.byteLength(JSON.stringify({ ok: true, payload: '' }));
  const boundary = { ok: true, payload: 'x'.repeat(2000 - overhead) };
  assert.equal(Buffer.byteLength(JSON.stringify(boundary)), 2000);
  const exact = fixture(t);
  await withFetch(() => jsonReply(boundary), async calls => {
    const result = await runGameObserver(exact.root, 'snapshot');
    assert.deepEqual(result.value.result, boundary);
    observed(result.value);
    assert.equal(calls.length, 1);
  });
  for (const [response, body] of [
    [new Response('{invalid JSON'), true],
    [jsonReply({ ok: 'yes' }), true],
    [{ ok: true, status: 200, body: null }, false],
  ]) {
    const f = fixture(t);
    await withFetch(() => response, async calls => {
      await refusal(runGameObserver(f.root, 'snapshot'), 'GAME_OBSERVER_RESPONSE_INVALID',
        { request: true, response: true, body });
      assert.equal(calls.length, 1);
    });
  }
  const oversized = fixture(t);
  const raw = Buffer.from(JSON.stringify({ ok: true, payload: 'x'.repeat(2001 - overhead) }));
  assert.equal(raw.length, 2001);
  const stream = streamedReply([raw.subarray(0, 900), raw.subarray(900, 1800), raw.subarray(1800)]);
  await withFetch(() => stream.response, async calls => {
    await refusal(runGameObserver(oversized.root, 'snapshot'), 'GAME_OBSERVER_RESPONSE_LIMIT',
      { request: true, response: true, body: false });
    assert.equal(calls.length, 1);
    assert.deepEqual(stream.state, { reads: 3, cancels: 1, releases: 1 });
  });
});

test('only secrets are redacted while authored host, port, endpoint and ordinary state remain complete', async t => {
  const f = fixture(t);
  const response = { ok: true, host: 'authored-host', port: 7654, endpoint: 'authored-endpoint',
    token: 'private-token', Authorization: 'Bearer private-authorization',
    nested: { password: 'private-password', descriptorPath: f.descriptorFile,
      note: 'before ' + TOKEN + ' after', bearer: 'Bearer private-bearer',
      apiKeyText: 'sk-abcdefghijklmnop', safe: [1, false, null, 'authored'],
      sequence: Array.from({ length: 257 }, (_value, index) => index % 10) },
    [TOKEN]: 'secret key name', source: f.descriptorFile };
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 2000);
  await withFetch(() => jsonReply(response), async calls => {
    const result = await runGameObserver(f.root, 'story_state');
    observed(result.value);
    assert.equal(result.value.resultRedacted, true);
    const redacted = result.value.result;
    for (const key of ['token', 'Authorization', TOKEN]) assert.equal(Object.hasOwn(redacted, key), false);
    for (const key of ['password', 'descriptorPath']) assert.equal(Object.hasOwn(redacted.nested, key), false);
    assert.equal(redacted.host, response.host);
    assert.equal(redacted.port, response.port);
    assert.equal(redacted.endpoint, response.endpoint);
    assert.deepEqual(redacted.nested.safe, response.nested.safe);
    assert.deepEqual(redacted.nested.sequence, response.nested.sequence, 'bounded authored arrays are not sliced at 256 entries');
    const raw = JSON.stringify(result.value);
    for (const secret of [TOKEN, f.descriptorFile, 'private-token', 'private-authorization',
      'private-password', 'private-bearer', 'sk-abcdefghijklmnop']) assert.equal(raw.includes(secret), false);
    assert.equal(calls.length, 1);
  });
});

test('status must echo every recorded identity field and other replies may not contradict supplied identity', async t => {
  for (const patch of [
    { pid: 12346 }, { owner: CALLER }, { sessionId: OTHER }, { label: 'different-label' },
    { role: 'owner' }, { readOnly: false }, { sessionId: undefined },
  ]) {
    const f = fixture(t);
    await withFetch(() => jsonReply(f.status(patch)), async calls => {
      await refusal(runGameObserver(f.root, 'observer_status'), 'GAME_OBSERVER_IDENTITY_MISMATCH',
        { request: true, response: true, body: true, phase: 'post-observation' });
      assert.equal(calls.length, 1);
    });
  }
  const f = fixture(t);
  await withFetch(() => jsonReply({ ok: true, sessionId: OTHER }), async calls => {
    await refusal(runGameObserver(f.root, 'snapshot'), 'GAME_OBSERVER_IDENTITY_MISMATCH',
      { request: true, response: true, body: true });
    assert.equal(calls.length, 1);
  });
});

test('CLI retains every qualifier and the complete sanitized Unicode result through immutable details', async t => {
  const f = fixture(t);
  const response = { ok: true, text: 'Ø'.repeat(900), secret: 'private-cli-secret' };
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 2000);
  await withFetch(() => jsonReply(response), async calls => {
    const cli = await runCLI(['game', 'observer', 'story_state', '--project', f.root,
      '--keys', '["chapter","room"]', '--prefix', '', '--limit', '8', '--offset', '4096', '--agent-id', CALLER], { env: {} });
    assert.equal(cli.exitCode, 0, cli.output);
    assert.ok(Buffer.byteLength(cli.output) <= 2048);
    const short = JSON.parse(cli.output);
    qualifiers(short);
    assert.equal(short.reportedAgentSessionUid, CALLER);
    assert.equal(short.recordedSession.owner, OWNER);
    assert.equal(short.shortened, true);
    assert.match(short.detail, /^details:[a-f0-9-]{36}$/);
    assert.deepEqual(short.result, { detailRef: short.detail, jsonPointer: '/result' });
    const detailFile = path.join(f.root, '.nomera-shift', 'details', short.detail.slice('details:'.length) + '.json');
    const original = fs.readFileSync(detailFile);
    const full = JSON.parse(original);
    observed(full);
    assert.equal(full.result.text, response.text);
    assert.equal(Object.hasOwn(full.result, 'secret'), false);
    assert.equal(original.includes(Buffer.from('private-cli-secret')), false);
    assert.deepEqual(wire(calls[0]), { command: 'story_state',
      args: { keys: ['chapter', 'room'], prefix: '', limit: 8, offset: 4096 }, expectedSession: f.expectedSession });
    const detail = await runCLI(['game', 'details', short.detail, '--project', f.root], { env: {} });
    assert.equal(detail.exitCode, 0, detail.output);
    assert.ok(Buffer.byteLength(detail.output) <= 2048);
    assert.deepEqual(fs.readFileSync(detailFile), original);
    assert.equal(calls.length, 1);
    f.noTaskStore();
  });
});

test('CLI overrides fail before dispatch and a detail-write failure never repeats a completed observer request', async t => {
  const f = fixture(t);
  await withFetch(forbiddenFetch, async calls => {
    for (const extra of [
      ['--descriptor', f.descriptorFile], ['--descriptor-file', f.descriptorFile],
      ['--module', 'private-module'], ['--owner', OWNER], ['--session-id', SESSION],
      ['--host', '127.0.0.1'], ['--port', '12345'], ['--token', TOKEN],
      ['--config', 'private-config'], ['--scene', 'room', '--scene', 'again'],
    ]) {
      const cli = await runCLI(['game', 'observer', 'snapshot', '--project', f.root, ...extra], { env: {} });
      assert.equal(cli.exitCode, 1);
      assert.ok(Buffer.byteLength(cli.output) <= 2048);
      assert.equal(cli.output.includes(TOKEN), false);
    }
    const invalidKeys = await runCLI(['game', 'observer', 'story_state', '--project', f.root, '--keys', 'not-json'], { env: {} });
    assert.equal(invalidKeys.exitCode, 1);
    const help = await runCLI(['game', 'observer', 'help'], { env: {} });
    assert.equal(help.exitCode, 0, help.output);
    assert.ok(Buffer.byteLength(help.output) <= 2048);
    assert.equal(JSON.parse(help.output).kind, 'game-observer-help');
    assert.equal(calls.length, 0);
  });
  const blocked = fixture(t);
  fs.writeFileSync(path.join(blocked.root, '.nomera-shift', 'details'), 'occupied details path');
  await withFetch(() => jsonReply({ ok: true, text: 'Ø'.repeat(900) }), async calls => {
    const cli = await runCLI(['game', 'observer', 'snapshot', '--project', blocked.root], { env: {} });
    assert.equal(cli.exitCode, 1);
    assert.ok(Buffer.byteLength(cli.output) <= 2048);
    const error = JSON.parse(cli.output);
    assert.equal(error.error.code, 'GAME_OBSERVER_OUTPUT_FAILED');
    assert.equal(error.requestAttempted, true);
    assert.equal(error.responseReceived, true);
    assert.equal(error.responseBodyReceived, true);
    assert.equal(error.retryOperation, false);
    assert.equal(error.cacheFreshness, 'unreported');
    assert.equal(error.nativeOwnershipVerified, false);
    assert.equal(calls.length, 1);
    assert.equal(fs.readFileSync(path.join(blocked.root, '.nomera-shift', 'details'), 'utf8'), 'occupied details path');
    blocked.noTaskStore();
  });
});
