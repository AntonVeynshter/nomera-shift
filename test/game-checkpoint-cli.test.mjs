import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { runGameCLI } from '../src/game-cli.mjs';
import { readGameTestCheckpoint } from '../src/game-test-checkpoint.mjs';

const OWNER = '33333333-3333-4333-8333-333333333333';
const ACTOR = '11111111-1111-4111-8111-111111111111';
const SUCCESSOR = '22222222-2222-4222-8222-222222222222';
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion=1;',
  'export function createGameProvider({configuration:c}){return {',
  'parse(_operation,args){return args;},validate(_operation,args){return args;},describe(){return [];},',
  "async execute(operation,args){fs.appendFileSync(c.log,JSON.stringify({operation,args})+'\\n');",
  "return {code:0,text:'status',structuredContent:{schema:'shift.game-status.v1',sessions:[",
  "{sessionId:'game-one',pid:4242,birth:'birth-exact',profileId:'profile-one',recordedAgentId:'" + OWNER + "',",
  "targetId:'page-one',runtime:'cdp',recordedStatus:'ready',processIdentityVerified:true}]}};}",
  '};}',
].join('\n');

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'shift-checkpoint-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.writeFileSync(path.join(root, 'provider.mjs'), providerSource);
  const log = path.join(root, 'calls.jsonl');
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'checkpoint-cli',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: {},
    game: { adapter: 'module', module: 'provider.mjs',
      sha256: createHash('sha256').update(providerSource).digest('hex'),
      operations: ['status'], configuration: { log } },
  }));
  const context = { taskId: 'game-test', sessionId: 'game-one',
    lastStep: 'Menu opened.', nextAction: 'Verify the transition to the scene.', notes: 'Verify Ж ◆◆ '.repeat(400) };
  const contextFile = path.join(root, 'context.json');
  fs.writeFileSync(contextFile, JSON.stringify(context));
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const run = async (command, extraFlags = {}, reference) => {
    const result = await runGameCLI({
      positional: ['game', 'checkpoint', command, ...(reference ? [reference] : [])],
      flags: { project: root, ...extraFlags },
    }, { cwd: root, env: {} });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    const value = JSON.parse(result.output);
    return { ...result, value };
  };
  const create = (id = randomUUID(), flags = {}) => run('create', {
    'context-file': contextFile, 'request-id': id, 'agent-id': ACTOR, agent: 'checkpoint-cli-writer', ...flags,
  });
  const noTaskStore = () => assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
  return { root, context, contextFile, calls, run, create, noTaskStore };
}

test('checkpoint help works without project, provider or actor', async () => {
  const result = await runGameCLI({ positional: ['game', 'checkpoint', 'help'], flags: {} },
    { cwd: os.tmpdir(), env: {} });
  assert.equal(result.exitCode, 0);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assert.match(result.output, /checkpoint/);
});

test('CLI stores complete Cyrillic context and keeps the immutable reference in bounded create and show output', async t => {
  const f = fixture(t), id = randomUUID();
  const created = await f.create(id);
  assert.equal(created.exitCode, 0, created.output);
  assert.match(created.value.reference, new RegExp('^game-checkpoint:' + id + ':[a-f0-9]{64}$'));
  assert.equal(created.value.replayed, false);
  const stored = readGameTestCheckpoint(f.root, created.value.reference);
  assert.equal(stored.checkpoint.reported.notes, f.context.notes);
  const shown = await f.run('show', {}, created.value.reference);
  assert.equal(shown.exitCode, 0, shown.output);
  assert.equal(shown.value.reference, created.value.reference);
  assert.equal(f.calls().length, 1, 'show reads the saved record only');
  f.noTaskStore();
});

test('CLI replay does not redispatch and a changed request keeps original checkpoint bytes', async t => {
  const f = fixture(t), id = randomUUID();
  const created = await f.create(id);
  assert.equal(created.exitCode, 0, created.output);
  const file = path.join(f.root, '.nomera-shift', 'game-checkpoints', id + '.json');
  const bytes = fs.readFileSync(file);
  const replay = await f.create(id);
  assert.equal(replay.exitCode, 0, replay.output);
  assert.equal(replay.value.reference, created.value.reference);
  assert.equal(replay.value.replayed, true);
  fs.writeFileSync(f.contextFile, JSON.stringify({ ...f.context, nextAction: 'Another action.' }));
  const conflict = await f.create(id);
  assert.equal(conflict.exitCode, 1);
  assert.equal(conflict.value.error.code, 'GAME_CHECKPOINT_CONFLICT');
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(f.calls().length, 1);
  f.noTaskStore();
});

test('CLI successor inspection is read-only and preserves match and authority limits in bounded output', async t => {
  const f = fixture(t);
  const created = await f.create();
  assert.equal(created.exitCode, 0, created.output);
  const inspected = await f.run('inspect', { 'agent-id': SUCCESSOR }, created.value.reference);
  assert.equal(inspected.exitCode, 0, inspected.output);
  assert.equal(inspected.value.reference, created.value.reference);
  assert.equal(inspected.value.identityMatch, 'matched');
  assert.equal(inspected.value.nativeControlGranted, false);
  assert.equal(inspected.value.freshConnectionVerified, false);
  assert.equal(inspected.value.gameReadiness, 'unobserved');
  assert.equal(f.calls().length, 2);
  assert.ok(f.calls().every(call => call.operation === 'status'));
  f.noTaskStore();
});

test('CLI rejects outside context, unknown flags and missing actor before any provider call', async t => {
  const f = fixture(t);
  const outside = path.join(path.dirname(f.root), 'outside-context-' + randomUUID() + '.json');
  fs.writeFileSync(outside, JSON.stringify(f.context));
  t.after(() => fs.rmSync(outside, { force: true }));
  const denied = await f.create(randomUUID(), { 'context-file': outside });
  assert.equal(denied.exitCode, 1);
  const override = await f.create(randomUUID(), { 'config-file': outside });
  assert.equal(override.exitCode, 1);
  const noActor = await f.run('create', { 'context-file': f.contextFile, 'request-id': randomUUID() });
  assert.equal(noActor.exitCode, 1);
  assert.deepEqual(f.calls(), []);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'game-checkpoints')), false);
  f.noTaskStore();
});

test('CLI context file cannot be read through a junction or directory symlink', async t => {
  const f = fixture(t);
  const outside = fs.mkdtempSync(path.join(path.dirname(f.root), 'checkpoint-context-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'context.json'), JSON.stringify(f.context));
  const linked = path.join(f.root, 'linked-context');
  fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await f.create(randomUUID(), { 'context-file': path.join(linked, 'context.json') });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(f.calls(), []);
  f.noTaskStore();
});

test('a failed detail write retains the request ID and saved checkpoint without repeating status', async t => {
  const f = fixture(t), id = randomUUID();
  const outside = fs.mkdtempSync(path.join(path.dirname(f.root), 'checkpoint-output-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(f.root, '.nomera-shift', 'details'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await f.create(id);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.requestId, id);
  assert.equal(result.value.retryOperation, false);
  const saved = path.join(f.root, '.nomera-shift', 'game-checkpoints', id + '.json');
  assert.equal(fs.existsSync(saved), true);
  assert.equal(f.calls().length, 1);
  assert.deepEqual(fs.readdirSync(outside), []);
  f.noTaskStore();
});


test('artifact-root revocation during context reading prevents checkpoint creation and status dispatch', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'new-allowed-root'));
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const originalOpen = fs.openSync;
  let changed = false;
  t.mock.method(fs, 'openSync', function(file, ...args) {
    if (!changed && typeof file === 'string' && path.resolve(file) === f.contextFile) {
      changed = true;
      const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
      profile.artifactRoots = ['new-allowed-root'];
      fs.writeFileSync(profileFile, JSON.stringify(profile));
    }
    return originalOpen.call(this, file, ...args);
  });
  const result = await f.create();
  assert.equal(changed, true, 'The fixture revokes the root at the context open boundary.');
  assert.equal(result.exitCode, 1, result.output);
  assert.deepEqual(f.calls(), []);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'game-checkpoints')), false);
  f.noTaskStore();
});
