import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { observeGameSession } from '../src/game-status.mjs';

const CURRENT = '11111111-1111-4111-8111-111111111111';
const RECORDED = '22222222-2222-4222-8222-222222222222';
const actor = { sessionUuid: CURRENT, name: 'status-fixture' };
const SESSION = 'external/session: alpha';
const hash = value => createHash('sha256').update(value).digest('hex');

// These self-contained functions become the entire fake provider package.
// They accept exactly the readonly request and do not call any native API.
function fixtureValidate(command, args) {
  if (!['status', 'game-status'].includes(command) ||
      args?.view !== 'sessions' || args?.offset !== 0 || args?.limit !== 8 ||
      Object.keys(args).sort().join(',') !== 'limit,offset,view') {
    throw Object.assign(new Error('fixture refuses another operation or identity override'),
      { code: 'FIXTURE_REQUEST_INVALID' });
  }
  return { ...args };
}
function fixtureExecute(config, command, args) {
  fixtureValidate(command, args);
  fs.appendFileSync(config.log, JSON.stringify({ command, args }) + '\n');
  if (config.throwError) throw Object.assign(new Error('PRIVATE_RUNTIME_TEXT'), config.throwError);
  return {
    text: config.text ?? 'PRIVATE_TEXT_IS_NOT_STATUS',
    code: config.exitCode ?? 0,
    ...(config.omitStructured ? {} : { structuredContent: config.data }),
  };
}

function fixture(t, data, { adapter = 'module', ...options } = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const temp = fs.mkdtempSync(path.join(parent, 'shift-game-status-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = fs.realpathSync.native(temp);
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const log = path.join(root, 'calls.jsonl');
  const configuration = { log, data, ...options };
  const common = ["import fs from 'node:fs';", fixtureValidate.toString(),
    fixtureExecute.toString()].join('\n');
  let game;
  let configFile;
  if (adapter === 'module') {
    const source = [common,
      'export const gameProviderApiVersion = 1;',
      'export async function createGameProvider({configuration}) {',
      '  return { validate: fixtureValidate,',
      '    parse() { throw new Error("No CLI parsing expected"); },',
      '    describe() { return []; },',
      '    execute(command,args) { return fixtureExecute(configuration,command,args); }',
      '  };',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(root, 'provider.mjs'), source);
    game = { adapter, module: 'provider.mjs', sha256: hash(source),
      operations: ['status'], configuration };
  } else {
    const packageRoot = path.join(root, 'toolbox');
    fs.mkdirSync(packageRoot);
    const entries = {
      'game-session.mjs': common +
        '\nexport function executeGame(command,args,{config}) { return fixtureExecute(config,command,args); }\n',
      'game-session-args.mjs': [fixtureValidate.toString(),
        'export const validateGameArgs = fixtureValidate;',
        'export function parseGameArgs() { throw new Error("No CLI parsing expected"); }',
        'export const GAME_TOOLS = [{command:"game-status",description:"fixture",properties:{},required:[],writes:false}];',
      ].join('\n'),
      'machine-config.mjs': "import fs from 'node:fs';\n" +
        'export function loadMachine(file) { return JSON.parse(fs.readFileSync(file,"utf8")); }\n',
    };
    const sha256 = {};
    for (const [name, source] of Object.entries(entries)) {
      fs.writeFileSync(path.join(packageRoot, name), source);
      sha256[name] = hash(source);
    }
    configFile = path.join(root, 'machine.json');
    fs.writeFileSync(configFile, JSON.stringify(configuration));
    game = { adapter, operations: ['status'],
      toolbox: { root: packageRoot, configFile, sha256 } };
  }
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = {
    schemaVersion: 1, projectId: 'status-test',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false }, game,
  };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  save();
  const calls = () => fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  return { root, profile, profileFile, configFile, save, calls };
}

const row = (changes = {}) => ({
  sessionId: SESSION, pid: 201, birth: 'opaque-birth:001',
  profileId: 'fixture-profile', recordedAgentId: RECORDED,
  targetId: 'target-1', runtime: 'fixture-runtime', recordedStatus: 'ready',
  processIdentityVerified: true, ...changes,
});
const data = sessions => ({ schema: 'shift.game-status.v1', sessions });
function assertNoGrant(value) {
  assert.equal(value.freshConnectionVerified, false);
  assert.equal(value.gameReadiness, 'unobserved');
  assert.equal(value.nativeControlGranted, false);
  assert.equal(value.runtimeBuildVerified, false);
  assert.equal(value.coverage, 'bounded-or-unreported');
}
function assertOneStatus(f, adapter = 'module') {
  assert.deepEqual(f.calls(), [{
    command: adapter === 'toolbox' ? 'game-status' : 'status',
    args: { view: 'sessions', offset: 0, limit: 8 },
  }]);
}

test('module observation selects the exact full structured row and makes one readonly request', async t => {
  const payload = data([
    ...Array.from({ length: 10 }, (_, n) => row({ sessionId: 'other-' + n })),
    row({ lastError: { message: 'PRIVATE_ROW_TEXT' } }),
  ]);
  payload.cliSummary = { sessions: [row({ pid: 999, birth: 'wrong-summary' })] };
  payload.freshConnectionVerified = true;
  payload.gameReadiness = 'ready';
  payload.nativeControlGranted = true;
  const f = fixture(t, payload);
  const originalProfile = fs.readFileSync(f.profileFile, 'utf8');
  const value = await observeGameSession(f.root, SESSION, { actor });
  assert.equal(value.kind, 'game-session-observation');
  assert.equal(value.availability, 'observed');
  assert.equal(value.selection, 'found');
  assert.equal(value.source, 'module');
  assert.deepEqual(value.identity, {
    sessionId: SESSION, pid: 201, birth: 'opaque-birth:001',
    profileId: 'fixture-profile', recordedAgentId: RECORDED,
    targetId: 'target-1', runtime: 'fixture-runtime',
  });
  assert.equal(value.recordedStatus, 'ready');
  assert.equal(value.processIdentityVerified, true);
  assert.equal(value.errorCode, null);
  assert.ok(Number.isFinite(Date.parse(value.observedFrom)));
  assert.ok(Date.parse(value.observedTo) >= Date.parse(value.observedFrom));
  assert.equal(JSON.stringify(value).includes('PRIVATE_'), false);
  assert.equal(fs.readFileSync(f.profileFile, 'utf8'), originalProfile);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
  assertOneStatus(f);
  assertNoGrant(value);
});

test('Toolbox status maps recorded controller and process identity without native permission', async t => {
  const payload = {
    schema: 'nomera.game-observation.v2',
    sessions: [{
      sessionId: SESSION, pid: 301, birth: 'opaque/native/birth',
      profile: 'fixture-profile', agentId: RECORDED.toUpperCase(),
      targetId: null, status: 'ready', processAlive: true,
      recordedConnection: true, stopAllowed: true, launchOwned: true,
      runtimeBinding: { runtime: 'godot-ordinary', verified: false, reason: 'OWNER_CHANGED' },
    }],
    cliSummary: { sessions: [] },
    sessionRecordsConfigured: true, sessionRecordsLimited: true, sessionFileCount: 75,
  };
  const f = fixture(t, payload, { adapter: 'toolbox' });
  const configBefore = fs.readFileSync(f.configFile, 'utf8');
  const value = await observeGameSession(f.root, SESSION, { actor });
  assert.equal(value.source, 'toolbox');
  assert.equal(value.selection, 'found');
  assert.equal(value.identity.recordedAgentId, RECORDED);
  assert.notEqual(value.identity.recordedAgentId, CURRENT);
  assert.equal(value.identity.profileId, 'fixture-profile');
  assert.equal(value.identity.runtime, 'godot-ordinary');
  assert.equal(value.recordedStatus, 'ready');
  assert.equal(value.processIdentityVerified, true);
  assert.equal(fs.readFileSync(f.configFile, 'utf8'), configBefore);
  assertOneStatus(f, 'toolbox');
  assertNoGrant(value);
});

test('missing, differently cased and duplicate IDs never select or free a session', async t => {
  for (const [sessions, selection] of [
    [[], 'missing'],
    [[row({ sessionId: SESSION.toUpperCase() })], 'missing'],
    [[row(), row({ pid: 202, birth: 'different' })], 'ambiguous'],
  ]) {
    const f = fixture(t, data(sessions));
    const value = await observeGameSession(f.root, SESSION, { actor });
    assert.equal(value.availability, 'observed');
    assert.equal(value.selection, selection);
    assert.equal(value.identity, null);
    assert.equal(value.processIdentityVerified, null);
    assert.equal(value.recordedStatus, null);
    assertOneStatus(f);
    assertNoGrant(value);
  }
});

test('unknown schemas, summary-only output and malformed selected identity are unavailable', async t => {
  for (const payload of [
    { schema: 'unrecognized.status.v1', sessions: [row()] },
    { schema: 'nomera.game-observation.v2', sessions: [row()] },
    { schema: 'shift.game-status.v1', cliSummary: { sessions: [row()] } },
    data([null]),
    data([row({ pid: 0 })]),
    data([row({ birth: { value: 'not-an-opaque-string' } })]),
    data([row({ birth: '   ' })]),
    data([row({ recordedAgentId: 'not-a-session-uuid' })]),
    data([row({ targetId: 'x'.repeat(257) })]),
  ]) {
    const f = fixture(t, payload);
    const value = await observeGameSession(f.root, SESSION, { actor });
    assert.equal(value.availability, 'unavailable');
    assert.equal(value.selection, 'invalid');
    assert.equal(value.errorCode, 'GAME_STATUS_INVALID');
    assert.equal(value.identity, null);
    assert.equal(value.processIdentityVerified, null);
    assertOneStatus(f);
    assertNoGrant(value);
  }
});

test('false and partial process assertions mean unverified, never stopped or ready', async t => {
  for (const [changes, verified] of [
    [{ processIdentityVerified: false, recordedStatus: 'stopped' }, false],
    [{ birth: null }, null],
    [{ pid: null }, null],
    [{ processIdentityVerified: null }, null],
  ]) {
    const f = fixture(t, data([row(changes)]));
    const value = await observeGameSession(f.root, SESSION, { actor });
    assert.equal(value.availability, 'observed');
    assert.equal(value.selection, 'found');
    assert.equal(value.processIdentityVerified, verified);
    assertOneStatus(f);
    assertNoGrant(value);
  }
  const f = fixture(t, {
    schema: 'nomera.game-observation.v2',
    sessions: [{ sessionId: SESSION, pid: 201, birth: 'opaque', status: 'ready', processAlive: false }],
  }, { adapter: 'toolbox' });
  const value = await observeGameSession(f.root, SESSION, { actor });
  assert.equal(value.processIdentityVerified, false);
  assert.equal(value.identity.runtime, null);
  assertOneStatus(f, 'toolbox');
  assertNoGrant(value);
});

test('provider failures keep only safe codes and never retry or parse error text', async t => {
  for (const [payload, options, code, source] of [
    [null, { throwError: { code: 'SESSION_FILE_INVALID', details: 'PRIVATE_ERROR_DETAIL' } }, 'SESSION_FILE_INVALID', null],
    [null, { throwError: { code: 'PRIVATE unsafe code' } }, 'GAME_PROVIDER_FAILED', null],
    [{ error: { code: 'STATUS_SOURCE_UNAVAILABLE', message: 'PRIVATE_ERROR_DETAIL' } }, { exitCode: 7 }, 'STATUS_SOURCE_UNAVAILABLE', 'module'],
    [{ error: { code: 'PRIVATE unsafe code' } }, { exitCode: 7 }, 'GAME_STATUS_UNAVAILABLE', 'module'],
  ]) {
    const f = fixture(t, payload, options);
    const value = await observeGameSession(f.root, SESSION, { actor });
    assert.equal(value.availability, 'unavailable');
    assert.equal(value.selection, 'unavailable');
    assert.equal(value.errorCode, code);
    assert.equal(value.source, source);
    assert.equal(value.identity, null);
    assert.equal(JSON.stringify(value).includes('PRIVATE'), false);
    assertOneStatus(f);
    assertNoGrant(value);
  }
});

test('invalid input or missing current actor refuses before a provider executes', async t => {
  const f = fixture(t, data([row()]));
  for (const sessionId of ['', ' \t ', '\0', 'é'.repeat(65)]) {
    await assert.rejects(observeGameSession(f.root, sessionId, { actor }),
      error => error.code === 'GAME_SESSION_ID_INVALID');
  }
  for (const ownActor of [undefined, {}, { sessionUuid: 'not-a-uuid' }]) {
    await assert.rejects(observeGameSession(f.root, SESSION, { actor: ownActor }),
      error => error.code === 'AGENT_ID_REQUIRED');
  }
  assert.equal(f.calls().length, 0);
});

test('current profile revocation is respected without fallback or extra calls', async t => {
  const f = fixture(t, data([row()]));
  assert.equal((await observeGameSession(f.root, SESSION, { actor })).selection, 'found');
  f.profile.game.operations = [];
  f.save();
  const revokedProfile = fs.readFileSync(f.profileFile, 'utf8');
  const value = await observeGameSession(f.root, SESSION, { actor });
  assert.equal(value.availability, 'unavailable');
  assert.equal(value.selection, 'unavailable');
  assert.equal(value.errorCode, 'GAME_OPERATION_NOT_ALLOWED');
  assert.equal(value.source, null);
  assert.equal(fs.readFileSync(f.profileFile, 'utf8'), revokedProfile);
  assertOneStatus(f);
  assertNoGrant(value);
});
