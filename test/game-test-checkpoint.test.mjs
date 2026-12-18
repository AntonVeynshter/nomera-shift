import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { loadProject } from '../src/profile-composition.mjs';
import {
  createGameTestCheckpoint, readGameTestCheckpoint, inspectGameTestCheckpoint,
} from '../src/game-test-checkpoint.mjs';

const CREATOR = '11111111-1111-4111-8111-111111111111';
const SUCCESSOR = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const actor = { sessionUuid: CREATOR, name: 'checkpoint-writer' };
const successor = { sessionUuid: SUCCESSOR, name: 'checkpoint-reader' };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const statusArgs = { view: 'sessions', offset: 0, limit: 8 };
const baseInput = {
  taskId: 'test-reception', sessionId: 'session-one',
  lastStep: 'Reached the reception desk.', nextAction: 'Inspect the existing cup-offer state.',
};
const originalSession = {
  sessionId: 'session-one', pid: 4242, birth: 'exact-birth-string',
  profileId: 'build-one', recordedAgentId: OWNER, targetId: 'page-one',
  runtime: 'cdp', recordedStatus: 'ready', processIdentityVerified: true,
};
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion = 1;',
  'export async function createGameProvider({configuration:c}) {',
  '  return {',
  "    parse(){throw Object.assign(new Error('CLI fixture not used'),{code:'GAME_ARGUMENTS_INVALID'});},",
  '    validate(operation,args){',
  "      if(operation!=='status'||!args||Object.keys(args).some(k=>!['view','offset','limit'].includes(k)))",
  "        throw Object.assign(new Error('Unexpected game operation'),{code:'GAME_ARGUMENTS_INVALID'});",
  '      return {...args};',
  '    },',
  '    describe(){return [];},',
  '    async execute(operation,args){',
  "      fs.appendFileSync(c.log,JSON.stringify({operation,args})+'\\n');",
  "      if(c.error)throw Object.assign(new Error('PRIVATE_PROVIDER_DIAGNOSTIC'),{code:c.error});",
  "      return {code:0,text:'status',structuredContent:c.status};",
  '    }',
  '  };',
  '}',
].join('\n');

function fixture(t, projectId = 'checkpoint-project') {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'shift-checkpoint-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const provider = path.join(root, 'provider.mjs');
  fs.writeFileSync(provider, providerSource);
  const log = path.join(root, 'provider-calls.jsonl');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = {
    schemaVersion: 1, projectId,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
    game: {
      adapter: 'module', module: 'provider.mjs', sha256: hash(providerSource),
      operations: ['status'],
      configuration: { log, status: { schema: 'shift.game-status.v1', sessions: [structuredClone(originalSession)] } },
    },
  };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  save();
  const calls = () => fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const checkpointFile = requestId => path.join(root, '.nomera-shift', 'game-checkpoints', requestId + '.json');
  const setSession = patch => {
    profile.game.configuration.status = { schema: 'shift.game-status.v1', sessions: [{ ...originalSession, ...patch }] };
    save();
  };
  const onlyStatus = () => {
    for (const call of calls()) assert.deepEqual(call, { operation: 'status', args: statusArgs });
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
    assert.equal(fs.existsSync(path.join(root, 'missing-helper.exe')), false);
  };
  return { root, profile, profileFile, save, calls, checkpointFile, setSession, onlyStatus };
}
const create = (f, requestId = randomUUID(), input = baseInput, writer = actor) =>
  createGameTestCheckpoint(f.root, input, { actor: writer, requestId });

test('checkpoint preserves reported context, original game owner and own writer without task or control authority', async t => {
  const f = fixture(t), id = randomUUID();
  const created = await create(f, id);
  assert.equal(created.ok, true);
  assert.equal(created.kind, 'game-test-checkpoint-created');
  assert.equal(created.replayed, false);
  assert.match(created.reference, new RegExp('^game-checkpoint:' + id + ':[a-f0-9]{64}$'));
  const record = created.checkpoint;
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.kind, 'game-test-checkpoint');
  assert.equal(record.id, id);
  assert.equal(record.projectId, f.profile.projectId);
  assert.deepEqual(record.recordedBy, actor);
  assert.deepEqual(record.reported, { ...baseInput, notes: '', claimedBuild: null, evidence: [] });
  assert.equal(record.observation.identity.recordedAgentId, OWNER);
  assert.equal(record.observation.identity.pid, originalSession.pid);
  assert.equal(record.observation.identity.birth, originalSession.birth);
  assert.equal(record.observation.freshConnectionVerified, false);
  assert.equal(record.observation.gameReadiness, 'unobserved');
  assert.equal(record.nativeControlTransferred, false);
  assert.equal(record.taskAssignmentVerified, false);
  assert.equal(created.reference.split(':').at(-1), record.sha256);
  const read = await readGameTestCheckpoint(f.root, created.reference);
  assert.equal(read.kind, 'game-test-checkpoint');
  assert.deepEqual(read.checkpoint, record);
  assert.equal(f.calls().length, 1);
  f.onlyStatus();
});

test('same normalized request replays without another status call; changed context or actor conflicts', async t => {
  const f = fixture(t), id = randomUUID();
  const first = await create(f, id);
  const bytes = fs.readFileSync(f.checkpointFile(id));
  f.setSession({ pid: 9090, birth: 'another-process' });
  const replay = await create(f, id, { ...baseInput, notes: '', claimedBuild: null, evidence: [] });
  assert.equal(replay.replayed, true);
  assert.equal(replay.reference, first.reference);
  assert.deepEqual(replay.checkpoint, first.checkpoint);
  assert.deepEqual(fs.readFileSync(f.checkpointFile(id)), bytes);
  await assert.rejects(() => create(f, id, { ...baseInput, nextAction: 'Different intended action.' }),
    { code: 'GAME_CHECKPOINT_CONFLICT' });
  await assert.rejects(() => create(f, id, baseInput, successor), { code: 'GAME_CHECKPOINT_CONFLICT' });
  assert.equal(f.calls().length, 1);
  f.onlyStatus();
});

test('successor inspects the same native instance with its own identity without rewriting the checkpoint', async t => {
  const f = fixture(t), id = randomUUID();
  const first = await create(f, id);
  const bytes = fs.readFileSync(f.checkpointFile(id));
  const inspected = await inspectGameTestCheckpoint(f.root, first.reference, { actor: successor });
  assert.equal(inspected.identityMatch, 'matched');
  assert.equal(inspected.recordedOwnerChanged, false);
  assert.deepEqual(inspected.inspectedBy, successor);
  assert.deepEqual(inspected.checkpoint, first.checkpoint);
  assert.equal(inspected.nativeControlGranted, false);
  assert.equal(inspected.taskAssignmentVerified, false);
  assert.equal(inspected.freshConnectionVerified, false);
  assert.equal(inspected.gameReadiness, 'unobserved');
  f.setSession({ recordedAgentId: SUCCESSOR });
  const changedOwner = await inspectGameTestCheckpoint(f.root, first.reference, { actor: successor });
  assert.equal(changedOwner.identityMatch, 'matched');
  assert.equal(changedOwner.recordedOwnerChanged, true);
  assert.equal(changedOwner.checkpoint.observation.identity.recordedAgentId, OWNER);
  assert.equal(changedOwner.observation.identity.recordedAgentId, SUCCESSOR);
  assert.equal(changedOwner.nativeControlGranted, false);
  assert.deepEqual(fs.readFileSync(f.checkpointFile(id)), bytes);
  assert.equal(f.calls().length, 3);
  f.onlyStatus();
});

test('PID reuse, profile or target changes are mismatches; process presence never grants native control', async t => {
  const f = fixture(t), first = await create(f);
  for (const patch of [
    { birth: 'recycled-pid-birth' }, { pid: 5151 },
    { profileId: 'different-build-profile' }, { targetId: 'different-page' },
  ]) {
    f.setSession(patch);
    const result = await inspectGameTestCheckpoint(f.root, first.reference, { actor: successor });
    assert.equal(result.identityMatch, 'mismatch', JSON.stringify(patch));
    assert.equal(result.nativeControlGranted, false);
  }
  assert.equal(f.calls().length, 5);
  f.onlyStatus();
});

test('missing session, incomplete identity or unverified process remain unknown', async t => {
  const f = fixture(t), first = await create(f);
  for (const patch of [
    { sessionId: 'another-session' }, { birth: null }, { targetId: null },
    { processIdentityVerified: false },
  ]) {
    f.setSession(patch);
    const result = await inspectGameTestCheckpoint(f.root, first.reference, { actor: successor });
    assert.equal(result.identityMatch, 'unknown', JSON.stringify(patch));
    assert.equal(result.freshConnectionVerified, false);
    assert.equal(result.gameReadiness, 'unobserved');
  }
  f.profile.game.configuration.status.sessions = [];
  f.save();
  const missing = await create(f);
  assert.equal(missing.checkpoint.observation.selection, 'missing');
  assert.equal(missing.checkpoint.observation.identity, null);
  f.onlyStatus();
});

test('provider failure still preserves reported context without exposing diagnostics or resolving Beads', async t => {
  const f = fixture(t), id = randomUUID();
  f.profile.game.configuration.error = 'GAME_STATUS_UNAVAILABLE';
  f.save();
  const result = await create(f, id);
  assert.equal(result.checkpoint.observation.availability, 'unavailable');
  assert.equal(result.checkpoint.observation.errorCode, 'GAME_STATUS_UNAVAILABLE');
  assert.equal(result.checkpoint.reported.nextAction, baseInput.nextAction);
  assert.equal(result.checkpoint.observation.identity, null);
  assert.equal(JSON.stringify(result).includes('PRIVATE_PROVIDER_DIAGNOSTIC'), false);
  assert.equal((await create(f, id)).replayed, true);
  assert.equal(f.calls().length, 1);
  f.onlyStatus();
});

test('digest tampering and incomplete records are refused and never overwritten by request replay', async t => {
  const f = fixture(t), id = randomUUID(), first = await create(f, id);
  const file = f.checkpointFile(id);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.reported.nextAction = 'Tampered on disk.';
  fs.writeFileSync(file, JSON.stringify(record));
  await assert.rejects(async () => readGameTestCheckpoint(f.root, first.reference),
    { code: 'GAME_CHECKPOINT_CHANGED' });
  const partial = '{"schemaVersion":1,"kind":"game-test-checkpoint",';
  fs.writeFileSync(file, partial);
  await assert.rejects(async () => readGameTestCheckpoint(f.root, first.reference),
    { code: 'GAME_CHECKPOINT_RECORD_INVALID' });
  await assert.rejects(() => create(f, id), e => e.code === 'GAME_CHECKPOINT_RECORD_INVALID');
  assert.equal(fs.readFileSync(file, 'utf8'), partial);
  assert.equal(f.calls().length, 1);
  f.onlyStatus();
});

test('copied cross-project records and stale loaded project identities cannot be adopted', async t => {
  const f = fixture(t, 'original-project'), other = fixture(t, 'other-project');
  const id = randomUUID(), first = await create(f, id);
  fs.mkdirSync(path.dirname(other.checkpointFile(id)), { recursive: true });
  fs.copyFileSync(f.checkpointFile(id), other.checkpointFile(id));
  await assert.rejects(async () => readGameTestCheckpoint(other.root, first.reference), e => Boolean(e.code));
  assert.equal(other.calls().length, 0);
  const loaded = loadProject(f.root, { });
  f.profile.projectId = 'changed-project';
  f.save();
  await assert.rejects(async () => readGameTestCheckpoint(loaded, first.reference), e => Boolean(e.code));
  await assert.rejects(() => createGameTestCheckpoint(loaded, baseInput, { actor, requestId: randomUUID() }),
    e => Boolean(e.code));
  assert.equal(f.calls().length, 1);
  f.onlyStatus();
  other.onlyStatus();
});

test('a symlink or Windows junction cannot redirect checkpoint storage outside the project', async t => {
  const f = fixture(t);
  const outside = fs.mkdtempSync(path.join(path.dirname(f.root), 'shift-checkpoint-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const linked = path.join(f.root, '.nomera-shift', 'game-checkpoints');
  fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(() => create(f), e => e.code === 'SYMLINK_PATH_REFUSED');
  assert.deepEqual(fs.readdirSync(outside), []);
  f.onlyStatus();
});

test('input limits fail without dispatch; evidence references and claimed build remain unverified data', async t => {
  const f = fixture(t);
  await create(f);
  const invalid = [
    { ...baseInput, taskId: '' }, { ...baseInput, sessionId: '' },
    { ...baseInput, taskId: 't'.repeat(129) }, { ...baseInput, sessionId: 's'.repeat(129) },
    { ...baseInput, lastStep: 'x'.repeat(4097) }, { ...baseInput, nextAction: 'x'.repeat(4097) },
    { ...baseInput, notes: 'x'.repeat(8193) }, { ...baseInput, claimedBuild: 'x'.repeat(1025) },
    { ...baseInput, evidence: Array.from({ length: 33 }, () => ({ ref: 'inert' })) },
    { ...baseInput, evidence: [{ ref: 'x'.repeat(2049) }] },
    { ...baseInput, evidence: [{ ref: 'inert', sha256: 'not-a-digest' }] },
    { ...baseInput, evidence: Array.from({ length: 32 }, () => ({ ref: 'x'.repeat(1100) })) },
    { ...baseInput, provider: 'untrusted-override' },
  ];
  for (const input of invalid) await assert.rejects(() => create(f, randomUUID(), input), e => Boolean(e.code));
  await assert.rejects(() => create(f, randomUUID(), baseInput, { sessionUuid: 'not-a-uuid', name: 'bad' }),
    e => Boolean(e.code));
  await assert.rejects(() => create(f, randomUUID(), baseInput, { sessionUuid: CREATOR, name: '' }),
    e => Boolean(e.code));
  await assert.rejects(() => create(f, '../not-an-id'), e => Boolean(e.code));
  assert.equal(f.calls().length, 1);
  const evidence = [{ ref: 'never-created-' + randomUUID() + '.json', sha256: 'a'.repeat(64) }];
  const evidenceAccesses = [];
  for (const [object, method] of [[fs, 'readFileSync'], [fs, 'openSync'], [fs.promises, 'readFile'], [fs.promises, 'open']]) {
    const original = object[method];
    t.mock.method(object, method, function(file, ...args) {
      if (String(file).endsWith(evidence[0].ref)) evidenceAccesses.push(method);
      return original.call(this, file, ...args);
    });
  }
  const accepted = await create(f, randomUUID(), {
    ...baseInput, claimedBuild: 'author-reported-build', evidence,
  });
  assert.deepEqual(evidenceAccesses, [], 'Checkpoint recording must not open evidence references.');
  assert.deepEqual(accepted.checkpoint.reported.evidence, evidence);
  assert.equal(accepted.checkpoint.reported.claimedBuild, 'author-reported-build');
  assert.equal(accepted.checkpoint.observation.runtimeBuildVerified, false);
  assert.equal(fs.existsSync(path.join(f.root, evidence[0].ref)), false);
  assert.equal(f.calls().length, 2);
  f.onlyStatus();
});
